import path from 'node:path';
import installer from 'electron-installer-debian';

const [src, output, version] = process.argv.slice(2);
process.umask(0o022);

await installer({
  src,
  version,
  dest: path.dirname(output),
  rename: () => output,
  arch: 'amd64',
  name: 'remarkable-buddies-manager',
  bin: 'ReMarkableBuddiesManager',
  productName: 'ReMarkableBuddies Manager',
  description: 'ReMarkableBuddies Manager desktop companion',
  maintainer: 'ReMarkableBuddies contributors <noreply@users.noreply.github.com>',
  compression: 'gzip',
  categories: ['Utility'],
});
