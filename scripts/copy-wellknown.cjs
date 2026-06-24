#!/usr/bin/env node

/* eslint-disable @typescript-eslint/no-var-requires */
const path = require('path');
const fs = require('fs');

const wellKnownPath = path.join(__dirname, '../.well-known');
const destPath = path.join(__dirname, '../apps/remix/public/.well-known');

console.log('Copying .well-known/ contents to apps');

fs.mkdirSync(destPath, { recursive: true });

for (const file of fs.readdirSync(wellKnownPath)) {
  const src = path.join(wellKnownPath, file);
  const dest = path.join(destPath, file);

  const srcContent = fs.readFileSync(src);
  const destContent = fs.existsSync(dest) ? fs.readFileSync(dest) : null;

  if (!destContent || !srcContent.equals(destContent)) {
    fs.writeFileSync(dest, srcContent);
  }
}
