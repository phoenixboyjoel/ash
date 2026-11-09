import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
const root=process.cwd();
const theme=readFileSync(join(root,'src/app/ash-theme.css'),'utf8');
const tokens=Object.fromEntries([...theme.matchAll(/--ash-([\w-]+):\s*(#[\da-f]{6});/gi)].map(m=>[m[1],m[2]]));
function luminance(hex:string){return hex.slice(1).match(/../g)!.map(c=>parseInt(c,16)/255).map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4).reduce((n,c,i)=>n+c*[.2126,.7152,.0722][i],0)}
function contrast(a:string,b:string){const x=luminance(a),y=luminance(b);return(Math.max(x,y)+.05)/(Math.min(x,y)+.05)}
test('all ASH application views share the owner Activity dark palette',()=>{
assert.equal(tokens.canvas,'#171d28');assert.equal(tokens.surface,'#1c222e');
assert.match(readFileSync(join(root,'src/app/globals.css'),'utf8'),/@import "\.\/ash-theme\.css"/);
for(const name of readdirSync(join(root,'src/components')).filter(n=>n.endsWith('.css'))){
const css=readFileSync(join(root,'src/components',name),'utf8');
assert.doesNotMatch(css,/color-scheme:\s*light\b/,name);
assert.doesNotMatch(css,/background(?:-color)?:\s*(?:white|#fff(?:fff)?)(?:[;}]|\s)/i,name);
}
});
test('shared normal text, status text and focus colors meet dark UI contrast targets',()=>{
for(const surface of ['canvas','surface','raised','inset'])
for(const text of ['text','muted','subtle','accent','success','warning','danger','info'])
assert.ok(contrast(tokens[text],tokens[surface])>=4.5,text+' on '+surface);
for(const status of ['accent','success','warning','danger','info'])
assert.ok(contrast(tokens[status],tokens[status+'-soft'])>=4.5,status);
for(const surface of ['accent-solid','accent-hover'])
assert.ok(contrast(tokens['on-accent'],tokens[surface])>=4.5,'button on '+surface);
assert.ok(contrast(tokens['control-border'],tokens.surface)>=3,'form control boundary');
});
test('desktop launch, local toolbar and native controls stay dark',()=>{
const main=readFileSync(join(root,'desktop/main.cjs'),'utf8');
assert.match(main,/nativeTheme\.themeSource = 'dark'/);
assert.match(main,/backgroundColor: '#171d28'/);
for(const file of ['welcome.html','original-ash-toolbar.html']){
const html=readFileSync(join(root,'desktop',file),'utf8');
assert.match(html,/color-scheme:dark/);assert.doesNotMatch(html,/color-scheme:light/);
}
});


test('embedded import preview and installed web launch use shared dark surfaces',()=>{
const component=readFileSync(join(root,'src/components/chat-import.tsx'),'utf8');
assert.match(component,/background: var\(--ash-inset\)/);
assert.doesNotMatch(component,/#(?:f4f6fa|dde3ed|234bd8|725020|a02b2b)\b/i);
const manifest=JSON.parse(readFileSync(join(root,'public/manifest.webmanifest'),'utf8'));
assert.equal(manifest.background_color,tokens.canvas);assert.equal(manifest.theme_color,tokens.canvas);
});
