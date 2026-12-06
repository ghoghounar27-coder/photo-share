'use strict';

/**
 * Owner gallery. This file never asks for the camera.
 * It lists photos a friend already chose to send, and it can copy the friend link.
 */

(function () {
  const root = document.getElementById('gallery');
  const list = document.getElementById('photo-list');
  const empty = document.getElementById('empty');
  const emptyUr = document.getElementById('empty-ur');
  const count = document.getElementById('count');
  const shareUrl = document.getElementById('share-url');
  const copyBtn = document.getElementById('copy');
  const copyStatus = document.getElementById('copy-status');
  const previewShare = document.getElementById('preview-share');
  const nameForm = document.getElementById('name-form');
  const nameInput = document.getElementById('owner-name');
  const nameStatus = document.getElementById('name-status');
  const namePreview = document.getElementById('name-preview');
  const namePreviewUr = document.getElementById('name-preview-ur');
  const rotateBtn = document.getElementById('rotate');
  const rotateStatus = document.getElementById('rotate-status');

  const galleryPath = root.dataset.galleryPath;
  let rotateArmed = false;
  let pendingRemove = '';

  function formatTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso || '';
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'medium',
    }).format(date);
  }

  function renderPhotos(photos) {
    pendingRemove = '';
    list.replaceChildren();
    const safe = Array.isArray(photos)
      ? photos.filter((photo) => photo && /^[a-f0-9]{32}$/.test(photo.id))
      : [];
    const hasPhotos = safe.length !== 0;
    empty.hidden = hasPhotos;
    if (emptyUr) emptyUr.hidden = hasPhotos;
    count.textContent = safe.length + (safe.length === 1 ? ' photo' : ' photos');
    for (const photo of safe) {
      const item = document.createElement('li');
      item.className = 'photo';
      const img = document.createElement('img');
      img.src = galleryPath + '/media/' + photo.id;
      img.alt = 'Photo received ' + formatTime(photo.createdAt || '');
      const time = document.createElement('time');
      time.dateTime = photo.createdAt || '';
      time.textContent = formatTime(photo.createdAt || '');
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn small ghost';
      remove.dataset.remove = photo.id;
      const en = document.createElement('span');
      en.className = 'en';
      en.textContent = 'Remove';
      const ur = document.createElement('span');
      ur.className = 'ur';
      ur.lang = 'ur';
      ur.dir = 'rtl';
      ur.textContent = 'ہٹائیں';
      remove.append(en, ur);
      item.append(img, time, remove);
      list.append(item);
    }
  }

  async function loadPhotos() {
    try {
      const res = await fetch(galleryPath + '/photos', { headers: { Accept: 'application/json' } });
      if (!res.ok) return;
      const data = await res.json();
      renderPhotos(data.photos);
    } catch (err) {
      /* Keep the list already on the page. */
    }
  }

  list.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-remove]');
    if (!button) return;
    const id = button.dataset.remove;
    if (!/^[a-f0-9]{32}$/.test(id)) return;
    if (pendingRemove !== id) {
      pendingRemove = id;
      for (const other of list.querySelectorAll('[data-remove] .en')) {
        other.textContent = 'Remove';
      }
      const label = button.querySelector('.en');
      if (label) label.textContent = 'Tap again to remove';
      return;
    }
    button.disabled = true;
    const res = await fetch(galleryPath + '/media/' + id, { method: 'DELETE' });
    if (res.ok || res.status === 404) await loadPhotos();
    else button.disabled = false;
  });

  copyBtn.addEventListener('click', async () => {
    const value = shareUrl.value;
    try {
      await navigator.clipboard.writeText(value);
      copyStatus.textContent = 'Copied. کاپی ہو گیا۔';
    } catch (err) {
      shareUrl.focus();
      shareUrl.select();
      copyStatus.textContent = 'Select the link above and copy it. اوپر والا لنک کاپی کریں۔';
    }
  });

  if (nameForm) {
    nameForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      nameStatus.textContent = '';
      const res = await fetch(galleryPath + '/owner-name', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ownerName: nameInput.value }),
      });
      if (res.status === 409) {
        nameStatus.textContent = 'The server locked this name. It was not changed.';
        return;
      }
      if (!res.ok) {
        nameStatus.textContent = 'The name was not saved.';
        return;
      }
      const data = await res.json();
      nameInput.value = data.ownerName;
      namePreview.textContent = data.ownerName;
      namePreviewUr.textContent = data.ownerName;
      nameStatus.textContent = 'Saved. Friends will see this name. نام محفوظ ہو گیا۔';
    });
  }

  if (rotateBtn) {
    rotateBtn.addEventListener('click', async () => {
      if (!rotateArmed) {
        rotateArmed = true;
        rotateStatus.textContent = 'Tap again to generate a new link. The current friend link will stop working. Photos you already have will stay. پرانا لنک بند کرنے کے لیے دوبارہ دبائیں۔';
        return;
      }
      rotateBtn.disabled = true;
      const res = await fetch(galleryPath + '/rotate-share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      rotateBtn.disabled = false;
      rotateArmed = false;
      if (!res.ok) {
        rotateStatus.textContent = 'The friend link was not changed.';
        return;
      }
      const data = await res.json();
      if (typeof data.shareUrl !== 'string' || !/^https?:\/\//.test(data.shareUrl)) {
        rotateStatus.textContent = 'The friend link was not changed.';
        return;
      }
      shareUrl.value = data.shareUrl;
      if (previewShare) previewShare.href = data.shareUrl;
      rotateStatus.textContent = 'New link ready. The old link is no longer active. Copy the new one. نیا لنک تیار ہے۔ پرانا لنک بند ہو گیا۔';
    });
  }

  loadPhotos();
  setInterval(loadPhotos, 8000);
})();
