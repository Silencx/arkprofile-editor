#!/usr/bin/env node
'use strict';
const fs = require('fs');
const { decode, encode } = require('./codec');

const [, , cmd, inFile, outFile] = process.argv;

function die(msg) { console.error(msg); process.exit(1); }

if (cmd === 'decode') {
  const buf = fs.readFileSync(inFile);
  const doc = decode(buf);
  fs.writeFileSync(outFile || inFile + '.json', JSON.stringify(doc, null, 2));
  console.log('decoded ->', outFile || inFile + '.json');
} else if (cmd === 'encode') {
  const doc = JSON.parse(fs.readFileSync(inFile, 'utf8'));
  const buf = encode(doc);
  fs.writeFileSync(outFile || inFile.replace(/\.json$/, ''), buf);
  console.log('encoded ->', outFile || inFile.replace(/\.json$/, ''), buf.length, 'bytes');
} else if (cmd === 'verify') {
  const buf = fs.readFileSync(inFile);
  const doc = decode(buf);
  const back = encode(doc);
  if (Buffer.compare(buf, back) === 0) console.log('OK: byte-identical round trip,', buf.length, 'bytes');
  else {
    let i = 0; while (i < Math.min(buf.length, back.length) && buf[i] === back[i]) i++;
    die(`FAIL: differs at byte ${i} (orig ${buf.length}, rebuilt ${back.length})`);
  }
} else {
  die('usage: cli.js decode|encode|verify <in> [out]');
}
