'use strict';
const fs = require('fs');
const path = require('path');
const { decode, encode } = require('./codec');

/* ---------- core, vscode-free (also used by tests / cli) ---------- */

function doDecode(binPath) {
  const buf = fs.readFileSync(binPath);
  const doc = decode(buf);
  const jsonPath = binPath + '.json';
  fs.writeFileSync(jsonPath, JSON.stringify(doc, null, 2));
  return jsonPath;
}

function doEncode(jsonPath) {
  const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  const bin = encode(doc);
  decode(bin); // sanity: rebuilt file must parse back cleanly before touching disk
  const binPath = jsonPath.replace(/\.json$/i, '');
  if (fs.existsSync(binPath)) fs.copyFileSync(binPath, binPath + '.bak');
  fs.writeFileSync(binPath, bin);
  return { binPath, bytes: bin.length, backup: fs.existsSync(binPath + '.bak') };
}

function doVerify(binPath) {
  const buf = fs.readFileSync(binPath);
  const back = encode(decode(buf));
  return Buffer.compare(buf, back) === 0
    ? { ok: true, bytes: buf.length }
    : { ok: false };
}

/* ---------- vscode glue ---------- */

function activate(context) {
  const vscode = require('vscode');

  const pickFile = async (uri, extTest, prompt) => {
    if (uri && uri.fsPath && extTest(uri.fsPath)) return uri.fsPath;
    const active = vscode.window.activeTextEditor?.document?.uri?.fsPath;
    if (active && extTest(active)) return active;
    const picked = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: prompt });
    return picked && picked[0] ? picked[0].fsPath : undefined;
  };

  const wrap = (fn) => async (uri) => {
    try { await fn(uri); }
    catch (e) { vscode.window.showErrorMessage(`ARK Profile: ${e.message}`); }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('arkprofile.decode', wrap(async (uri) => {
      const p = await pickFile(uri, (f) => f.endsWith('.arkprofile'), 'Decode');
      if (!p) return;
      const jsonPath = doDecode(p);
      const doc = await vscode.workspace.openTextDocument(jsonPath);
      await vscode.window.showTextDocument(doc);
      vscode.window.showInformationMessage(`Decoded to ${path.basename(jsonPath)}. Edit values, then run "Encode JSON back to .arkprofile".`);
    })),

    vscode.commands.registerCommand('arkprofile.encode', wrap(async (uri) => {
      const p = await pickFile(uri, (f) => f.endsWith('.arkprofile.json'), 'Encode');
      if (!p) return;
      const dirty = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === p && d.isDirty);
      if (dirty) await dirty.save();
      const res = doEncode(p);
      vscode.window.showInformationMessage(
        `Wrote ${path.basename(res.binPath)} (${res.bytes} bytes)${res.backup ? ', previous file saved as .bak' : ''}.`
      );
    })),

    vscode.commands.registerCommand('arkprofile.verify', wrap(async (uri) => {
      const p = await pickFile(uri, (f) => f.endsWith('.arkprofile'), 'Verify');
      if (!p) return;
      const res = doVerify(p);
      if (res.ok) vscode.window.showInformationMessage(`Round-trip OK: ${res.bytes} bytes, byte-identical.`);
      else vscode.window.showWarningMessage('Round-trip NOT byte-identical. Do not encode edits of this file.');
    }))
  );
}

function deactivate() {}

module.exports = { activate, deactivate, doDecode, doEncode, doVerify };
