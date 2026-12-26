import { getDownloadEngine } from './basalt-transfer.mjs';
const engine = getDownloadEngine();
try {
  const urls = JSON.parse(process.argv[2]), target = process.argv[3];
  if (!target) throw new Error('下载目标缺失。');
  let last = 0;
  await engine.download({ urls, target, onProgress: p => { if (Date.now() - last > 200 || p.downloaded === p.total) { process.stdout.write(JSON.stringify(p) + '\n'); last = Date.now(); } } });
} catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
finally { engine.close(); }
