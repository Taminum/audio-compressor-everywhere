(() => {
  'use strict';

  const sessions = new Map();
  const stoppingNow = new Set();
  const startGenByTab = new Map();
  const canceledGenByTab = new Map();
  let localStartSeq = 0;
  const peakBuf = new Float32Array(1024);
  let meterTargetTabId = null;
  let meterTimer = 0;
  let meterPort = null;
  let meterTicksSent = 0;

  function peakOf(an) {
    if (!an) return 0;
    an.getFloatTimeDomainData(peakBuf);
    return acPeak(peakBuf);
  }

  function applyGain(param, target, ac, immediate) {
    if (!param) return;
    if (immediate || !ac || !Number.isFinite(ac.currentTime) || typeof param.setTargetAtTime !== 'function') {
      param.value = target;
      return;
    }
    const now = ac.currentTime;
    try {
      if (typeof param.cancelAndHoldAtTime === 'function') {
        param.cancelAndHoldAtTime(now);
      } else if (typeof param.cancelScheduledValues === 'function') {
        param.cancelScheduledValues(now);
        param.setValueAtTime(param.value, now);
      }
      param.setTargetAtTime(target, now, 0.008);
    } catch {
      param.value = target;
    }
  }

  function clearSuspendTimer(sess) {
    if (sess && sess.suspendTimer) {
      clearTimeout(sess.suspendTimer);
      sess.suspendTimer = 0;
    }
  }

  function stopMeterIfIdle() {
    if (meterPort && meterTargetTabId !== null && sessions.has(meterTargetTabId)) return;
    meterTargetTabId = null;
    if (meterTimer) {
      clearInterval(meterTimer);
      meterTimer = 0;
    }
  }

  function emitMeterTick() {
    if (meterTargetTabId === null || !meterPort) {
      stopMeterIfIdle();
      return;
    }
    const sess = sessions.get(meterTargetTabId);
    if (!sess || sess.closed) {
      stopMeterIfIdle();
      return;
    }
    const inVal = acToDb(peakOf(sess.inAn));
    const outLin = peakOf(sess.outAn);
    const outVal = acToDb(outLin);
    const reduction = sess.dsp && sess.dsp.comp ? Number(sess.dsp.comp.reduction || 0) : 0;
    try {
      meterPort.postMessage({
        type: 'cr:meterTick',
        tabId: sess.tabId,
        in: inVal,
        out: outVal,
        reduction: sess.abBypass ? 0 : reduction,
        clip: outLin >= 0.985,
        ctxState: sess.ac ? sess.ac.state : 'closed',
      });
      meterTicksSent++;
    } catch {
      meterPort = null;
      meterTargetTabId = null;
      if (meterTimer) {
        clearInterval(meterTimer);
        meterTimer = 0;
      }
    }
  }

  function setMeterTarget(tabId) {
    if (tabId === null || tabId === undefined || !meterPort) {
      meterTargetTabId = null;
      if (meterTimer) {
        clearInterval(meterTimer);
        meterTimer = 0;
      }
      return;
    }
    meterTargetTabId = tabId;
    if (!meterTimer) {
      meterTimer = setInterval(emitMeterTick, 120);
    }
    emitMeterTick();
  }

  chrome.runtime.onConnect.addListener(port => {
    if (!port || port.name !== 'cr-meter') return;
    if (meterPort && meterPort !== port) {
      try { meterPort.disconnect(); } catch {}
    }
    meterPort = port;
    port.onMessage.addListener(msg => {
      if (!msg || msg.type !== 'watch') return;
      setMeterTarget(msg.tabId ?? null);
    });
    port.onDisconnect.addListener(() => {
      if (meterPort === port) {
        meterPort = null;
        setMeterTarget(null);
      }
    });
  });

  async function releaseSession(tabId, reason, notifySw) {
    const sess = sessions.get(tabId);
    if (!sess || sess.closed) return false;
    stoppingNow.add(tabId);
    sess.closed = true;
    clearSuspendTimer(sess);
    sessions.delete(tabId);
    if (meterTargetTabId === tabId) setMeterTarget(null);

    try {
      if (sess.outGain && sess.ac && sess.ac.state === 'running') {
        const now = sess.ac.currentTime;
        if (typeof sess.outGain.gain.cancelScheduledValues === 'function') sess.outGain.gain.cancelScheduledValues(now);
        sess.outGain.gain.setValueAtTime(0, now);
      }
      if (sess.outGain) sess.outGain.gain.value = 0;
    } catch {}

    const nodes = [sess.src, sess.inAn, sess.outAn, sess.outGain];
    if (sess.dsp) {
      nodes.push(sess.dsp.comp, sess.dsp.gain, sess.dsp.shaper, sess.dsp.dryGain, sess.dsp.wetGain, sess.dsp.output);
    }
    for (const n of nodes) {
      try { if (n) n.disconnect(); } catch {}
    }

    if (notifySw) {
      chrome.runtime.sendMessage({ type: 'offscreen:ended', tabId, reason: reason || 'track_ended' }).catch(() => {});
    }

    for (const t of sess.tracks) {
      try { t.onended = null; } catch {}
      try { t.stop(); } catch {}
    }

    if (sess.ac) {
      try { sess.ac.onstatechange = null; } catch {}
      if (sess.ac.state !== 'closed') {
        try { await sess.ac.close(); } catch {}
      }
    }

    stoppingNow.delete(tabId);
    return true;
  }

  async function startSession(msg) {
    const { tabId, streamId, effective, abBypass, tabMuted } = msg;
    const myGen = Number.isInteger(msg.startGen) ? msg.startGen : ++localStartSeq;
    startGenByTab.set(tabId, myGen);
    const isCanceled = () => startGenByTab.get(tabId) !== myGen || (canceledGenByTab.get(tabId) || 0) >= myGen;

    if (sessions.has(tabId)) {
      await releaseSession(tabId, 'restart', false);
    }
    if (isCanceled()) return { ok: false, reason: 'start_aborted' };

    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: streamId,
          },
        },
        video: false,
      });
    } catch (err) {
      return { ok: false, reason: 'capture_failed', err: String(err && err.message ? err.message : err) };
    }

    if (isCanceled()) {
      for (const t of stream.getTracks()) { try { t.stop(); } catch {} }
      return { ok: false, reason: 'start_aborted' };
    }

    const vTracks = stream.getVideoTracks();
    for (const vt of vTracks) {
      try { vt.stop(); } catch {}
    }
    const aTracks = stream.getAudioTracks();
    if (!aTracks.length) {
      for (const t of stream.getTracks()) { try { t.stop(); } catch {} }
      return { ok: false, reason: 'no_audio_track' };
    }

    let ac = null;
    try {
      ac = new AudioContext();
      if (ac.state === 'suspended') {
        await Promise.race([
          ac.resume().catch(() => {}),
          new Promise(r => setTimeout(r, 1500)),
        ]);
      }
      if (isCanceled()) {
        for (const t of stream.getTracks()) { try { t.stop(); } catch {} }
        if (ac.state !== 'closed') { try { await ac.close(); } catch {} }
        return { ok: false, reason: 'start_aborted' };
      }
      if (ac.state !== 'running') {
        const failReason = 'ctx_' + ac.state;
        for (const t of stream.getTracks()) { try { t.stop(); } catch {} }
        try { await ac.close(); } catch {}
        return { ok: false, reason: failReason };
      }

      const src = ac.createMediaStreamSource(stream);
      const inAn = ac.createAnalyser();
      inAn.fftSize = 1024;
      const outAn = ac.createAnalyser();
      outAn.fftSize = 1024;
      const dsp = acCreateDsp(ac);
      const outGain = ac.createGain();
      const effNorm = acNormalizeSettings(effective || {});
      outGain.gain.value = tabMuted ? 0 : 1;

      acApplyDsp(dsp, effNorm, !!abBypass, { immediate: true });

      src.connect(inAn);
      src.connect(dsp.input);
      dsp.output.connect(outAn);
      dsp.output.connect(outGain);
      outGain.connect(ac.destination);

      const sess = {
        tabId,
        stream,
        tracks: stream.getTracks(),
        audioTrack: aTracks[0],
        ac,
        src,
        dsp,
        inAn,
        outAn,
        outGain,
        effective: effNorm,
        abBypass: !!abBypass,
        tabMuted: !!tabMuted,
        suspendTimer: 0,
        closed: false,
      };
      sessions.set(tabId, sess);

      aTracks[0].onended = () => {
        if (!sess.closed && !stoppingNow.has(tabId)) {
          releaseSession(tabId, 'track_ended', true);
        }
      };
      ac.onstatechange = () => {
        if (sess.closed || stoppingNow.has(tabId)) return;
        if (ac.state === 'running') {
          clearSuspendTimer(sess);
          return;
        }
        if (ac.state === 'closed') {
          releaseSession(tabId, 'ctx_closed', true);
          return;
        }
        if (ac.state === 'suspended' || ac.state === 'interrupted') {
          ac.resume().catch(() => {});
          if (!sess.suspendTimer) {
            sess.suspendTimer = setTimeout(() => {
              sess.suspendTimer = 0;
              if (!sess.closed && !stoppingNow.has(tabId) && sess.ac && sess.ac.state !== 'running') {
                releaseSession(tabId, 'ctx_' + sess.ac.state, true);
              }
            }, 2500);
          }
        }
      };

      return {
        ok: true,
        ctxState: ac.state,
        audioTracks: aTracks.length,
        videoTracks: vTracks.length,
      };
    } catch (err) {
      for (const t of stream.getTracks()) { try { t.stop(); } catch {} }
      if (ac && ac.state !== 'closed') {
        try { await ac.close(); } catch {}
      }
      return { ok: false, reason: 'audio_graph_failed', err: String(err && err.message ? err.message : err) };
    }
  }

  function snapshotSession(tabId) {
    const sess = sessions.get(tabId);
    if (!sess || sess.closed) return { active: false, activeCount: sessions.size };
    const inLin = peakOf(sess.inAn);
    const outLin = peakOf(sess.outAn);
    return {
      active: true,
      activeCount: sessions.size,
      ctxState: sess.ac ? sess.ac.state : 'closed',
      inPeak: +inLin.toFixed(5),
      outPeak: +outLin.toFixed(5),
      inDb: +acToDb(inLin).toFixed(2),
      outDb: +acToDb(outLin).toFixed(2),
      reduction: sess.dsp && sess.dsp.comp ? +Number(sess.dsp.comp.reduction || 0).toFixed(2) : 0,
      outGainValue: sess.outGain ? +sess.outGain.gain.value.toFixed(4) : 0,
      abBypass: sess.abBypass,
      tabMuted: sess.tabMuted,
      trackState: sess.audioTrack ? sess.audioTrack.readyState : 'none',
      sampleRate: sess.ac ? Number(sess.ac.sampleRate || 0) : 0,
      baseLatency: sess.ac && Number.isFinite(sess.ac.baseLatency) ? +sess.ac.baseLatency.toFixed(5) : null,
      outputLatency: sess.ac && Number.isFinite(sess.ac.outputLatency) ? +sess.ac.outputLatency.toFixed(5) : null,
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('offscreen:')) return;
    (async () => {
      if (msg.type === 'offscreen:start') {
        sendResponse(await startSession(msg));
        return;
      }
      if (msg.type === 'offscreen:stop') {
        const curGen = startGenByTab.get(msg.tabId) || localStartSeq;
        canceledGenByTab.set(msg.tabId, Math.max(canceledGenByTab.get(msg.tabId) || 0, Number(msg.stopGen || curGen)));
        const stopped = await releaseSession(msg.tabId, msg.reason || 'user_stop', false);
        sendResponse({ ok: true, stopped, activeCount: sessions.size, activeTabs: [...sessions.keys()] });
        return;
      }
      if (msg.type === 'offscreen:list') {
        sendResponse({
          ok: true,
          activeCount: sessions.size,
          activeTabs: [...sessions.keys()],
          meterActive: !!(meterTimer && meterPort),
          meterTicksSent,
        });
        return;
      }
      if (msg.type === 'offscreen:tabMute') {
        const sess = sessions.get(msg.tabId);
        if (sess && !sess.closed) {
          sess.tabMuted = !!msg.muted;
          applyGain(sess.outGain.gain, sess.tabMuted ? 0 : 1, sess.ac, false);
        }
        sendResponse({ ok: !!sess });
        return;
      }
      if (msg.type === 'offscreen:setAb') {
        const sess = sessions.get(msg.tabId);
        if (sess && !sess.closed) {
          sess.abBypass = !!msg.abBypass;
          acApplyDsp(sess.dsp, sess.effective, sess.abBypass);
        }
        sendResponse({ ok: !!sess });
        return;
      }
      if (msg.type === 'offscreen:updateConfig') {
        const updates = Array.isArray(msg.updates) ? msg.updates : [];
        for (const u of updates) {
          const sess = sessions.get(u.tabId);
          if (!sess || sess.closed) continue;
          sess.effective = acNormalizeSettings(u.effective || {});
          acApplyDsp(sess.dsp, sess.effective, sess.abBypass);
        }
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === 'offscreen:setMeter') {
        setMeterTarget(msg.tabId ?? null);
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === 'offscreen:state') {
        sendResponse(snapshotSession(msg.tabId));
        return;
      }
      sendResponse({ ok: false });
    })().catch(e => sendResponse({ ok: false, err: String(e && e.message ? e.message : e) }));
    return true;
  });

  const stopAllOnUnload = () => {
    if (meterPort) {
      try { meterPort.disconnect(); } catch {}
      meterPort = null;
    }
    setMeterTarget(null);
    for (const tabId of [...sessions.keys()]) {
      releaseSession(tabId, 'offscreen_unload', false);
    }
  };
  window.addEventListener('pagehide', stopAllOnUnload);
  window.addEventListener('unload', stopAllOnUnload);
})();
