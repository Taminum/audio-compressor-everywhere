(() => {
  'use strict';

  const sessions = new Map();
  const stoppingNow = new Set();
  const peakBuf = new Float32Array(1024);
  let meterTargetTabId = null;
  let meterTimer = 0;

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

  function stopMeterIfIdle() {
    if (meterTargetTabId !== null && sessions.has(meterTargetTabId)) return;
    meterTargetTabId = null;
    if (meterTimer) {
      clearInterval(meterTimer);
      meterTimer = 0;
    }
  }

  function emitMeterTick() {
    if (meterTargetTabId === null) return;
    const sess = sessions.get(meterTargetTabId);
    if (!sess || sess.closed) {
      stopMeterIfIdle();
      return;
    }
    const inVal = acToDb(peakOf(sess.inAn));
    const outLin = peakOf(sess.outAn);
    const outVal = acToDb(outLin);
    const reduction = sess.dsp && sess.dsp.comp ? Number(sess.dsp.comp.reduction || 0) : 0;
    chrome.runtime
      .sendMessage({
        type: 'cr:meterTick',
        tabId: sess.tabId,
        in: inVal,
        out: outVal,
        reduction: sess.abBypass ? 0 : reduction,
        clip: outLin >= 0.985,
        ctxState: sess.ac ? sess.ac.state : 'closed',
      })
      .catch(() => {
        // Попап закрыт — прекращаем опрос метра во избежание лишнего CPU
        meterTargetTabId = null;
        stopMeterIfIdle();
      });
  }

  function setMeterTarget(tabId) {
    if (tabId === null || tabId === undefined) {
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

  async function releaseSession(tabId, reason, notifySw) {
    const sess = sessions.get(tabId);
    if (!sess || sess.closed) return false;
    stoppingNow.add(tabId);
    sess.closed = true;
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
    if (notifySw) {
      chrome.runtime.sendMessage({ type: 'offscreen:ended', tabId, reason: reason || 'track_ended' }).catch(() => {});
    }
    return true;
  }

  async function startSession(msg) {
    const { tabId, streamId, effective, abBypass, tabMuted } = msg;
    if (sessions.has(tabId)) {
      await releaseSession(tabId, 'restart', false);
    }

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
        await ac.resume().catch(() => {});
      }
      if (ac.state !== 'running') {
        for (const t of stream.getTracks()) { try { t.stop(); } catch {} }
        try { await ac.close(); } catch {}
        return { ok: false, reason: 'ctx_' + ac.state };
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
        closed: false,
      };
      sessions.set(tabId, sess);

      aTracks[0].onended = () => {
        if (!sess.closed && !stoppingNow.has(tabId)) {
          releaseSession(tabId, 'track_ended', true);
        }
      };
      ac.onstatechange = () => {
        if (ac.state === 'closed' && !sess.closed && !stoppingNow.has(tabId)) {
          releaseSession(tabId, 'ctx_closed', true);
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
        const stopped = await releaseSession(msg.tabId, msg.reason || 'user_stop', false);
        sendResponse({ ok: true, stopped, activeCount: sessions.size });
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
    setMeterTarget(null);
    for (const tabId of [...sessions.keys()]) {
      releaseSession(tabId, 'offscreen_unload', false);
    }
  };
  window.addEventListener('pagehide', stopAllOnUnload);
  window.addEventListener('unload', stopAllOnUnload);
})();
