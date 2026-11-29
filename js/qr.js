// Draw QR codes and scan them with the camera.
import qrcode from '../vendor/qrcode.mjs';

export function drawQr(canvas, text) {
  // Short codes (0-9 A-Z) use the compact "alphanumeric" QR mode, with medium error correction so a
  // bit of screen glare doesn't stop the scan. Long codes need byte mode and every square we can get.
  const alnum = /^[0-9A-Z $%*+\-./:]+$/.test(text);
  const qr = qrcode(0, alnum ? 'M' : 'L');
  qr.addData(text, alnum ? 'Alphanumeric' : 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 4;
  const scale = Math.max(4, Math.floor(720 / (n + quiet * 2)));
  const size = (n + quiet * 2) * scale;
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#000';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
    }
  }
  return n;
}

/**
 * Start the rear camera and resolve with the first QR text found.
 * Returns { promise, stop }.
 */
export function scanQr(video) {
  let stopped = false;
  let stream = null;
  let raf = 0;
  const stop = () => {
    stopped = true;
    cancelAnimationFrame(raf);
    stream?.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  };

  const promise = (async () => {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 1280 } },
      audio: false,
    });
    if (stopped) { stop(); throw new Error('cancelled'); }
    video.srcObject = stream;
    await video.play();

    const detector = 'BarcodeDetector' in window
      ? await BarcodeDetector.getSupportedFormats().then((f) => (f.includes('qr_code') ? new BarcodeDetector({ formats: ['qr_code'] }) : null)).catch(() => null)
      : null;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    return new Promise((resolve, reject) => {
      const tick = async () => {
        if (stopped) return reject(new Error('cancelled'));
        if (video.readyState >= 2 && video.videoWidth) {
          try {
            let text = null;
            if (detector) {
              const codes = await detector.detect(video);
              text = codes[0]?.rawValue || null;
            } else if (window.jsQR) {
              const w = video.videoWidth, h = video.videoHeight;
              canvas.width = w; canvas.height = h;
              ctx.drawImage(video, 0, 0, w, h);
              const img = ctx.getImageData(0, 0, w, h);
              text = window.jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' })?.data || null;
            }
            if (text) { stop(); return resolve(text); }
          } catch { /* keep trying */ }
        }
        raf = requestAnimationFrame(tick);
      };
      tick();
    });
  })();

  return { promise, stop };
}
