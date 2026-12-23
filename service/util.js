'use strict';

const fs = require('fs');

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Grava via arquivo temporario + rename. O temporario vai para o disco (fsync) antes da
 * troca: uma queda de energia logo depois nao deixa o arquivo vazio.
 * No Windows o rename falha (EPERM/EBUSY/EACCES) enquanto outro programa le o arquivo sem
 * permitir exclusao (ex.: go2rtc servindo status.json, PowerShell lendo .env): tenta de novo
 * por ~0,3 s (o servico inteiro espera, entao curto) e, em ultimo caso, grava direto.
 */
function writeFileAtomic(file, data) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  for (let i = 0; i < 10; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      sleepSync(30);
    }
  }
  fs.writeFileSync(file, data);
  try { fs.unlinkSync(tmp); } catch { /* ja removido */ }
}

module.exports = { writeFileAtomic, sleepSync };
