'use strict';

/**
 * Friend photo page.
 *
 * The camera is requested only after the Allow button is clicked.
 * The photo is uploaded only after the Send button is clicked.
 * Loading this file does not start the camera, take a picture, or upload.
 */

(function () {
  const uploadPath = document.body.dataset.uploadPath || '';
  const stages = ['consent', 'preview', 'review', 'done', 'declined', 'error'];

  const allowBtn = document.getElementById('allow');
  const declineBtn = document.getElementById('decline');
  const takeBtn = document.getElementById('take');
  const stopBtn = document.getElementById('stop');
  const sendBtn = document.getElementById('send');
  const retakeBtn = document.getElementById('retake');
  const discardBtn = document.getElementById('discard');
  const errorBackBtn = document.getElementById('error-back');
  const video = document.getElementById('preview');
  const shot = document.getElementById('shot');
  const previewError = document.getElementById('preview-error');
  const sendError = document.getElementById('send-error');
  const errorDetail = document.getElementById('error-detail');
  const declinedDetail = document.getElementById('declined-detail');

  let stream = null;
  let pendingBlob = null;
  let shotUrl = '';

  function show(name) {
    for (const id of stages) {
      const el = document.getElementById('stage-' + id);
      if (el) el.hidden = id !== name;
    }
    document.body.dataset.stage = name;
  }

  function stopCamera() {
    if (!stream) return;
    for (const track of stream.getTracks()) track.stop();
    stream = null;
    if (video) video.srcObject = null;
  }

  function dropPending() {
    pendingBlob = null;
    if (shotUrl) {
      URL.revokeObjectURL(shotUrl);
      shotUrl = '';
    }
    if (shot) shot.removeAttribute('src');
  }

  function cameraFailureMessage(err) {
    if (!window.isSecureContext) {
      return 'The camera needs a secure https connection (or localhost). Nothing was taken and nothing was sent.';
    }
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return 'You did not allow the camera. No photo was taken and nothing was sent.';
    }
    if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      return 'No camera was found. No photo was taken and nothing was sent.';
    }
    return 'The camera did not start. No photo was taken and nothing was sent.';
  }

  function showError(message) {
    stopCamera();
    dropPending();
    if (errorDetail) errorDetail.textContent = message;
    allowBtn.disabled = false;
    declineBtn.disabled = false;
    show('error');
  }

  function showDeclined(tookPhoto) {
    stopCamera();
    dropPending();
    if (declinedDetail) {
      declinedDetail.textContent = tookPhoto
        ? 'You took a photo on this page, and it was not sent.'
        : 'No photo was taken.';
    }
    show('declined');
  }

  // BEGIN openStream
  async function openStream() {
    const tries = [
      { video: { facingMode: 'user' }, audio: false },
      { video: true, audio: false },
    ];
    let lastError = null;
    for (const constraints of tries) {
      try {
        const next = await navigator.mediaDevices.getUserMedia(constraints);
        for (const track of next.getAudioTracks()) track.stop();
        return next;
      } catch (err) {
        lastError = err;
        if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError' || err.name === 'SecurityError')) {
          throw err;
        }
      }
    }
    throw lastError || new Error('no camera');
  }
  // END openStream

  // BEGIN onAllow
  async function onAllow() {
    allowBtn.disabled = true;
    declineBtn.disabled = true;
    previewError.hidden = true;
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw Object.assign(new Error('no camera api'), { name: 'NotFoundError' });
      }
      stream = await openStream();
      video.playsInline = true;
      video.muted = true;
      video.autoplay = true;
      video.srcObject = stream;
      show('preview');
      try {
        await video.play();
      } catch (err) {
        if (!video.videoWidth) throw err;
      }
    } catch (err) {
      showError(cameraFailureMessage(err));
    }
  }
  // END onAllow

  async function snapshot() {
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) throw new Error('no frame');
    const maxWidth = 1280;
    const scale = width > maxWidth ? maxWidth / width : 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext('2d');
    ctx.translate(canvas.width, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob((result) => {
        if (result) resolve(result);
        else reject(new Error('no blob'));
      }, 'image/jpeg', 0.85);
    });
    return blob;
  }

  async function onTake() {
    takeBtn.disabled = true;
    previewError.hidden = true;
    try {
      const blob = await snapshot();
      pendingBlob = blob;
      if (shotUrl) URL.revokeObjectURL(shotUrl);
      shotUrl = URL.createObjectURL(blob);
      shot.src = shotUrl;
      stopCamera();
      sendBtn.disabled = false;
      sendError.hidden = true;
      show('review');
    } catch (err) {
      previewError.hidden = false;
    } finally {
      takeBtn.disabled = false;
    }
  }

  // BEGIN onRetake
  async function onRetake() {
    dropPending();
    sendError.hidden = true;
    try {
      stream = await openStream();
      video.playsInline = true;
      video.muted = true;
      video.srcObject = stream;
      show('preview');
      try {
        await video.play();
      } catch (err) {
        if (!video.videoWidth) throw err;
      }
    } catch (err) {
      showError(cameraFailureMessage(err));
    }
  }
  // END onRetake

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('read failed'));
      reader.readAsDataURL(blob);
    });
  }

  // BEGIN onSend
  async function onSend() {
    if (!pendingBlob || sendBtn.disabled) return;
    sendBtn.disabled = true;
    sendError.hidden = true;
    try {
      const image = await blobToDataUrl(pendingBlob);
      const res = await fetch(uploadPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image }),
      });
      if (!res.ok) throw new Error('not sent');
      dropPending();
      stopCamera();
      show('done');
    } catch (err) {
      sendBtn.disabled = false;
      sendError.hidden = false;
    }
  }
  // END onSend

  allowBtn.addEventListener('click', onAllow);
  declineBtn.addEventListener('click', () => showDeclined(false));
  takeBtn.addEventListener('click', onTake);
  stopBtn.addEventListener('click', () => showDeclined(false));
  sendBtn.addEventListener('click', onSend);
  retakeBtn.addEventListener('click', onRetake);
  discardBtn.addEventListener('click', () => showDeclined(true));
  errorBackBtn.addEventListener('click', () => {
    stopCamera();
    dropPending();
    allowBtn.disabled = false;
    declineBtn.disabled = false;
    show('consent');
  });

  window.addEventListener('pagehide', stopCamera);
  show('consent');
})();
