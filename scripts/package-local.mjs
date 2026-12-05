// Local packaging of the release files for the current platform. No upload, tag, signing credential or inference service.
//   pnpm package:local [dir]                 Library tgz and this platform's Studio ZIP
//   pnpm package:local [dir] --studio-only   Studio ZIP only (release builds pack the Library once, on macOS)
// Supported: macOS ARM64 (ad-hoc signed .app) and Windows x64 (portable folder). The destination must be empty.
import {execFileSync} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync,copyFileSync,readdirSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const version=JSON.parse(readFileSync(join(root,'package.json'))).version;
for(const part of ['library','studio']) if(JSON.parse(readFileSync(join(root,part,'package.json'))).version!==version)throw new Error('Package versions must equal root version');
const platform={'darwin-arm64':'macos-arm64','win32-x64':'windows-x64'}[`${process.platform}-${process.arch}`];
if(!platform)throw new Error('Studio packaging is supported on macOS ARM64 and Windows x64 only');
if(!process.env.npm_execpath)throw new Error('Use pnpm package:local');
const args=process.argv.slice(2);
const studioOnly=args.includes('--studio-only');
const run=(command,cwd=root)=>execFileSync(process.execPath,[process.env.npm_execpath,...command],{cwd,stdio:'inherit'});
const out=resolve(args.find(arg=>!arg.startsWith('--'))??join(root,'dist/releases',version));
mkdirSync(out,{recursive:true});
if(readdirSync(out).length)throw new Error('Artifact destination must be empty; use a new directory for another local build');
const artifacts=[];
run(['build:library']);
if(!studioOnly){
  run(['pack','--pack-destination',out],join(root,'library'));
  const tgz=`voxspindle-library-${version}.tgz`;
  const archive=execFileSync('tar',['-tzf',join(out,tgz)],{encoding:'utf8'}).trim().split(/\r?\n/);
  if(archive.some(f=>!/^package\/(?:dist\/.*\.(?:js|d\.ts)|package\.json|README\.md|LICENSE)$/.test(f)))throw new Error('Unexpected Library package contents');
  artifacts.push({name:tgz,kind:'library'});
}
// The established application identity (bundle identifier). App data and credentials are named "VoxSpindle Studio".
process.env.VOXSPINDLE_BUILD_ID='local.voxspindle.studio.local';
run(['--filter','@voxspindle/studio','package']);
// Archive the complete postBuild payload (studio/scripts/standalone.mjs), never Electrobun's installer wrapper.
const zip=`VoxSpindle-Studio-${version}-${platform}.zip`;
if(platform==='macos-arm64'){
  execFileSync('/usr/bin/ditto',['-c','-k','--sequesterRsrc','--keepParent',join(root,'studio/build/standalone/VoxSpindle Studio.app'),join(out,zip)]);
  artifacts.push({name:zip,kind:'studio',platform,signing:{signature:'ad-hoc',developerId:false,notarized:false}});
}else{
  // Windows' own bsdtar writes a ZIP for a .zip destination.
  execFileSync(join(process.env.SystemRoot??'C:\\Windows','System32','tar.exe'),['-a','-c','-f',join(out,zip),'-C',join(root,'studio/build/standalone'),'VoxSpindle Studio']);
  artifacts.push({name:zip,kind:'studio',platform,signing:{authenticode:false}});
}
copyFileSync(join(root,'docs/distribution.md'),join(out,'INSTALL.md'));
mkdirSync(join(out,'examples'));for(const file of ['headless.ts','custom-provider.ts','scripts.ts','workspace.ts','director.ts'])copyFileSync(join(root,'examples',file),join(out,'examples',file));
for(const item of artifacts){const bytes=readFileSync(join(out,item.name));Object.assign(item,{bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});}
writeFileSync(join(out,'SHA256SUMS'),artifacts.map(x=>`${x.sha256}  ${x.name}`).join('\n')+'\n');
const commit=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
writeFileSync(join(out,'artifacts.json'),JSON.stringify({version,commit,artifacts},null,2)+'\n');
console.log(`Local artifacts: ${out}`);
