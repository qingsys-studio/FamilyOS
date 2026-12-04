'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const PKG_NAME = 'family-os-desktop';

function fail(message, code) {
  console.error(message);
  process.exit(code);
}

function readCurrent() {
  const pkgPath = path.join(ROOT, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    fail(`无法读取 package.json：${err.message}`, 2);
  }
  if (typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)) {
    fail(`当前 package.json 版本「${pkg.version}」不是 x.y.z。`, 2);
  }
  return pkg.version;
}

function apply(version) {
  if (!VERSION_RE.test(version || '')) {
    fail('版本号格式必须是 x.y.z，例如 0.3.1', 2);
  }

  const pkgPath = path.join(ROOT, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.version = version;
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  const lockPath = path.join(ROOT, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    const lock = fs.readFileSync(lockPath, 'utf8');
    const nextLock = lock.replace(
      new RegExp(`("name": "${PKG_NAME}",\\s*"version": ")[0-9]+\\.[0-9]+\\.[0-9]+(")`, 'g'),
      `$1${version}$2`
    );
    if (nextLock === lock) {
      fail('package-lock.json 未找到可更新的项目版本字段。', 3);
    }
    fs.writeFileSync(lockPath, nextLock);
  }

  const preloadPath = path.join(ROOT, 'preload.js');
  const preload = fs.readFileSync(preloadPath, 'utf8');
  const nextPreload = preload.replace(
    /version:\s*'[0-9]+\.[0-9]+\.[0-9]+'/,
    `version: '${version}'`
  );
  if (nextPreload === preload) {
    fail('preload.js 未找到可更新的版本字段。', 3);
  }
  fs.writeFileSync(preloadPath, nextPreload);
}

const command = process.argv[2];
if (command === 'current') {
  process.stdout.write(readCurrent());
} else if (command === 'apply') {
  apply(process.argv[3]);
} else {
  fail('用法: node scripts/set-version.js current|apply x.y.z', 1);
}
