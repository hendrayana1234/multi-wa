// 📤 Ekspor chat satu akun WhatsApp Web ke berkas JSON (Multi WA 1.6.0, 2 Des 2026).
//
// Gunanya: riwayat chat lama yang hanya ada di HP (mis. sebelum nomor ditautkan ke gateway server)
// diambil lewat WhatsApp Web yang sudah login di Multi WA, disimpan ke satu berkas, lalu berkas itu
// dikirim ke server (grup WA "Bahan untuk Admin"). Aplikasi TIDAK mengirim apa pun ke internet sendiri.
//
// Cara kerja: kode di bawah dijalankan di halaman WhatsApp Web (main world) lewat executeJavaScript,
// memakai modul internal WhatsApp Web (window.require('WAWebCollections') dst. — sama seperti
// pustaka whatsapp-web.js). Modul internal bisa berubah tanpa pemberitahuan, jadi setiap langkah
// dibungkus try/catch dan galatnya ikut ditulis di berkas (bagian "galat") supaya bisa diperbaiki.

const { dialog, app } = require('electron');
const fs = require('fs');
const path = require('path');

// Dijalankan DI DALAM halaman WhatsApp Web. Tak boleh memakai variabel dari luar fungsi ini.
async function ambilChat(opsi) {
  const galat = [];
  const req = (nama) => {
    try { return window.require(nama); } catch (e) { galat.push(`require ${nama}: ${e.message}`); return null; }
  };
  const C = req('WAWebCollections');
  if (!C || !C.Chat) return { ok: false, galat: galat.concat('Modul WAWebCollections tidak ditemukan (WhatsApp Web berubah?)') };
  const Muat = req('WAWebChatLoadMessages');
  const Kontak = req('WAWebApiContact');
  const Cmd = (req('WAWebCmd') || {}).Cmd;
  const tunggu = (ms) => new Promise((ok) => setTimeout(ok, ms));
  let sudahDiag = false;

  // 1.6.3: chat yang belum pernah dibuka belum punya msgLoadState → loadEarlierMsgs gagal
  // ("reading 'pendingInitialLoading'"). Coba beberapa bentuk panggilan; bila tetap gagal, BUKA chat-nya
  // (Cmd.openChatBottom) lalu coba lagi. Galat pertama disertai diagnosa bentuk modul.
  // 1.6.4: bentuk argumen loadEarlierMsgs berubah-ubah antar versi WA Web; 1.6.3 masih "reading
  // 'pendingInitialLoading'" walau chat.msgs.msgLoadState ADA → coba semua bentuk; berhasil = jumlah pesan
  // bertambah (bukan nilai balik). Bentuk yang berhasil diingat untuk chat berikutnya.
  let caraJalan = -1;
  const caraNama = ['(msgs)', '(chat,msgs)', '(chat)', '({chat,msgs})', '({chat})', 'chat.loadEarlierMsgs', 'msgs.loadEarlierMsgs'];
  const caraSemua = (chat) => [
    () => Muat.loadEarlierMsgs(chat.msgs),
    () => Muat.loadEarlierMsgs(chat, chat.msgs),
    () => Muat.loadEarlierMsgs(chat),
    () => Muat.loadEarlierMsgs({ chat, msgs: chat.msgs }),
    () => Muat.loadEarlierMsgs({ chat }),
    () => chat.loadEarlierMsgs(),
    () => chat.msgs.loadEarlierMsgs(),
  ];
  const jumlah = (chat) => { try { return chat.msgs.length || chat.msgs.getModelsArray().length; } catch (e) { return 0; } };
  async function muatLebih(chat, jid) {
    const cara = caraSemua(chat);
    const urut = caraJalan >= 0 ? [caraJalan].concat(cara.map((_, i) => i).filter((i) => i !== caraJalan)) : cara.map((_, i) => i);
    const catat = [];
    for (let putar = 0; putar < 2; putar++) {
      for (const i of urut) {
        const sebelum = jumlah(chat);
        try {
          const r = await cara[i]();
          await tunggu(200);
          const tambah = jumlah(chat) - sebelum;
          if (tambah > 0 || (Array.isArray(r) && r.length)) { caraJalan = i; return { ok: true, tambah: Math.max(tambah, 1) }; }
          if (chat.msgs.msgLoadState && chat.msgs.msgLoadState.noEarlierMsgs) return { ok: true, tambah: 0 }; // habis
          catat.push(`${caraNama[i]}=tak bertambah`);
        } catch (e) { catat.push(`${caraNama[i]}: ${e.message}`); }
      }
      if (putar === 0 && Cmd && Cmd.openChatBottom) {
        try { await Cmd.openChatBottom({ chat }); } catch (e) {
          try { await Cmd.openChatBottom(chat); } catch (e2) { /* lanjut */ }
        }
        await tunggu(1500);
        catat.length = 0;
      }
    }
    if (!sudahDiag) {
      sudahDiag = true;
      let ls = '';
      try { ls = JSON.stringify(chat.msgs.msgLoadState).slice(0, 200); } catch (e) { /* abaikan */ }
      galat.unshift(`DIAGNOSA 1.6.4: Muat=[${Object.keys(Muat || {}).join(',')}] msgLoadState=${ls} cara: ${catat.join(' | ').slice(0, 900)}`);
    }
    galat.push(`muat lama ${jid}: ${catat.slice(-1)[0] || '?'}`);
    return { ok: false };
  }

  const batas = opsi.sejak; // detik unix
  const ser = (id) => (id && (id._serialized || String(id))) || null;
  const nomorDari = (wid) => {
    const s = ser(wid) || '';
    if (s.endsWith('@c.us') || s.endsWith('@s.whatsapp.net')) return s.split('@')[0];
    if (s.endsWith('@lid') && Kontak && Kontak.getPhoneNumber) {
      try { const pn = Kontak.getPhoneNumber(wid); if (pn) return ser(pn).split('@')[0]; } catch (e) { /* lanjut */ }
    }
    return null;
  };
  const LEWATI = new Set(['e2e_notification', 'notification_template', 'gp2', 'call_log', 'protocol', 'ciphertext', 'revoked', 'notification', 'broadcast_notification']);

  const hasil = [];
  let chats = [];
  try { chats = C.Chat.getModelsArray(); } catch (e) { galat.push('Chat.getModelsArray: ' + e.message); }

  for (const chat of chats) {
    const jid = ser(chat.id);
    if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter') || jid === 'status@broadcast') continue;
    if ((chat.t || 0) < batas) continue; // tak ada kegiatan sejak batas

    // Muat pesan lama sampai melewati batas tanggal atau habis (maks opsi.putaran kali).
    for (let i = 0; i < opsi.putaran; i++) {
      let pesan = [];
      try { pesan = chat.msgs.getModelsArray(); } catch (e) { break; }
      const tertua = pesan.length ? pesan[0].t : 0;
      if (pesan.length && tertua < batas) break;
      if (chat.msgs.msgLoadState && chat.msgs.msgLoadState.noEarlierMsgs) break;
      if (!Muat || !Muat.loadEarlierMsgs) break;
      const r = await muatLebih(chat, jid);
      if (!r.ok || !r.tambah) break;
    }

    let daftar = [];
    try { daftar = chat.msgs.getModelsArray(); } catch (e) { galat.push(`msgs ${jid}: ${e.message}`); continue; }
    const pesan = [];
    for (const m of daftar) {
      if (!m || (m.t || 0) < batas || LEWATI.has(m.type)) continue;
      pesan.push({
        id: ser(m.id),
        dariSaya: !!(m.id && m.id.fromMe),
        waktu: m.t,
        jenis: m.type,
        teks: m.type === 'chat' ? (m.body || '') : (m.caption || m.filename || ''),
      });
    }
    if (!pesan.length) continue;
    let nama = null;
    try { nama = chat.formattedTitle || (chat.contact && (chat.contact.name || chat.contact.pushname)) || null; } catch (e) { /* abaikan */ }
    hasil.push({ jid, nomor: nomorDari(chat.id), nama, pesan });
  }

  let saya = null;
  try { saya = ser(req('WAWebUserPrefsMeUser').getMeUser()); } catch (e) { /* abaikan */ }
  if (!saya) {
    // cadangan: WA Web menyimpan nomor sendiri di localStorage ("628…:12@c.us")
    try {
      const w = JSON.parse(localStorage.getItem('last-wid-md') || localStorage.getItem('last-wid') || 'null');
      if (w) saya = String(w).replace(/:\d+@/, '@');
    } catch (e) { /* abaikan */ }
  }
  return { ok: true, saya, chat: hasil, galat };
}

/** Tanya rentang waktu lalu baca chat dari halaman. null = batal / gagal (pesan sudah ditampilkan). */
async function bacaChat({ win, acc, wc }, judul) {
  const pilih = await dialog.showMessageBox(win, {
    type: 'question',
    title: judul,
    message: `${judul} — akun "${acc.name}"`,
    detail: 'Hanya chat pribadi (grup tidak ikut), tanpa media. Ambil chat sejak berapa lama?\n' +
      'Semakin jauh, semakin lama (bisa beberapa menit). Jangan tutup aplikasi selama proses.',
    buttons: ['30 hari', '90 hari', '180 hari', '1 tahun', 'Batal'],
    defaultId: 1,
    cancelId: 4,
  });
  const hari = [30, 90, 180, 365][pilih.response];
  if (!hari) return null;

  const sejak = Math.floor(Date.now() / 1000) - hari * 86400;
  const judulLama = win.getTitle();
  win.setTitle(`Multi WA — membaca chat ${acc.name}…`);
  win.setProgressBar(2, { mode: 'indeterminate' }); // nilai > 1 = berjalan tanpa persen
  let data;
  try {
    data = await wc.executeJavaScript(`(${ambilChat.toString()})(${JSON.stringify({ sejak, putaran: 40 })})`, true);
  } catch (e) {
    data = { ok: false, galat: [String(e && e.message || e)] };
  } finally {
    win.setProgressBar(-1);
    win.setTitle(judulLama);
  }
  if (!data || !data.ok) {
    await dialog.showMessageBox(win, {
      type: 'error', title: `${judul} gagal`,
      message: 'Chat tidak bisa dibaca dari WhatsApp Web.',
      detail: ((data && data.galat) || []).join('\n') || 'Tanpa keterangan. Pastikan akun sudah login & chat sudah tampil.',
    });
    return null;
  }
  return {
    format: 'multiwa-ekspor-chat/1',
    aplikasi: `Multi WA ${app.getVersion()}`,
    akun: acc.name,
    saya: data.saya,
    dibuat: new Date().toISOString(),
    sejakHari: hari,
    chat: data.chat,
    galat: data.galat,
  };
}

const hitungPesan = (isi) => isi.chat.reduce((n, c) => n + c.pesan.length, 0);

/** Menu: simpan ke berkas JSON. */
async function eksporChat(ctx) {
  const { win, acc } = ctx;
  const isi = await bacaChat(ctx, 'Ekspor chat ke berkas');
  if (!isi) return;
  const aman = acc.name.replace(/[^\w\- ]+/g, '').trim() || 'akun';
  const tgl = new Date().toISOString().slice(0, 10);
  const simpan = await dialog.showSaveDialog(win, {
    title: 'Simpan ekspor chat',
    defaultPath: path.join(app.getPath('desktop'), `ekspor-chat-${aman}-${tgl}.json`),
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (simpan.canceled || !simpan.filePath) return;
  fs.writeFileSync(simpan.filePath, JSON.stringify(isi));
  await dialog.showMessageBox(win, {
    type: 'info', title: 'Ekspor chat selesai',
    message: `${isi.chat.length} chat, ${hitungPesan(isi)} pesan tersimpan.`,
    detail: simpan.filePath + (isi.galat.length ? `\n\nCatatan: ${isi.galat.length} galat kecil ikut tercatat di berkas.` : ''),
  });
}

/**
 * Menu: kirim langsung ke server (alamat + kunci dari pengaturan "Atur server ekspor").
 * Dikirim per potongan ±400 KB (batas unggah server); server menyimpan idempoten, jadi aman diulang.
 */
async function kirimKeServer(ctx, server) {
  const { win } = ctx;
  if (!server || !server.url || !server.kunci) {
    await dialog.showMessageBox(win, {
      type: 'warning', title: 'Server belum diatur',
      message: 'Alamat server ekspor belum diatur.',
      detail: 'Salin kode pengaturan (diawali "multiwa-server|") lalu pilih ikon tray › "Atur server ekspor (tempel dari clipboard)".',
    });
    return;
  }
  const isi = await bacaChat(ctx, 'Kirim chat ke server');
  if (!isi) return;

  const kepala = { ...isi, chat: [] };
  const potongan = [];
  let kini = [], ukuran = 0;
  for (const c of isi.chat) {
    const u = JSON.stringify(c).length;
    if (kini.length && ukuran + u > 400000) { potongan.push(kini); kini = []; ukuran = 0; }
    kini.push(c); ukuran += u;
  }
  if (kini.length) potongan.push(kini);

  let diterima = 0, baru = 0;
  const judulLama = win.getTitle();
  try {
    for (let i = 0; i < potongan.length; i++) {
      win.setTitle(`Multi WA — mengirim ke server ${i + 1}/${potongan.length}…`);
      win.setProgressBar((i + 1) / potongan.length);
      let r, j;
      for (let coba = 1; coba <= 3; coba++) {
        try {
          r = await fetch(server.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Ekspor-Key': server.kunci },
            body: JSON.stringify({ ...kepala, chat: potongan[i] }),
          });
          j = await r.json().catch(() => null);
          if (r.ok && j && j.ok) break;
          if (r.status === 401 || r.status === 404 || r.status === 400) break; // tak akan berhasil diulang
        } catch (e) { j = { pesan: e.message }; }
        await new Promise((ok) => setTimeout(ok, 2000 * coba));
      }
      if (!r || !r.ok || !j || !j.ok) {
        throw new Error(`Potongan ${i + 1}/${potongan.length} ditolak: ${(j && j.pesan) || (r ? 'HTTP ' + r.status : 'tak tersambung')}`);
      }
      diterima += j.diterima || 0;
      baru += j.baru || 0;
    }
  } catch (e) {
    win.setProgressBar(-1); win.setTitle(judulLama);
    await dialog.showMessageBox(win, {
      type: 'error', title: 'Kirim ke server gagal', message: e.message,
      detail: `Yang sudah terkirim tetap tersimpan (${diterima} pesan). Aman untuk diulang.`,
    });
    return;
  }
  win.setProgressBar(-1); win.setTitle(judulLama);
  await dialog.showMessageBox(win, {
    type: 'info', title: 'Terkirim ke server',
    message: `${isi.chat.length} chat, ${diterima} pesan terkirim (${baru} baru, sisanya sudah ada).`,
    detail: isi.galat.length ? `Catatan: ${isi.galat.length} galat kecil:\n${isi.galat.slice(0, 5).join('\n')}` : '',
  });
}

/** Tray: ambil pengaturan server dari clipboard. Bentuk: multiwa-server|<url>|<kunci> */
function bacaPengaturanServer(teks) {
  // Spasi/ganti baris diabaikan: baris panjang yang disalin dari terminal/chat sering terpotong
  // jadi beberapa baris (1.6.1). Kode boleh berada di tengah teks lain.
  const bersih = String(teks || '').replace(/\s+/g, '');
  const m = bersih.match(/multiwa-server\|(https:\/\/[^|]+)\|([0-9a-f]{16,})/i);
  return m ? { url: m[1], kunci: m[2].toLowerCase() } : null;
}

module.exports = { eksporChat, kirimKeServer, bacaPengaturanServer };
