import { describe,it,expect } from 'vitest';
import { readFileSync } from 'node:fs';
const css=readFileSync(new URL('./style.css',import.meta.url),'utf8');
const lum=(hex:string)=>{
  const parts=hex.match(/[0-9a-f]{2}/gi)!;
  const [r,g,b]=parts.map(part=>{const n=parseInt(part,16)/255;return n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4;});
  return 0.2126*r!+0.7152*g!+0.0722*b!;
};
const contrast=(a:string,b:string)=>{const x=lum(a),y=lum(b);return (Math.max(x,y)+0.05)/(Math.min(x,y)+0.05);};
describe('primary button accessibility tokens',()=>{
  it('meets WCAG AA contrast for 14px white labels',()=>{
    expect(css).toContain('button:not(.ghost):not(.nav-step){background:#355baf;color:#fff');
    expect(contrast('355baf','ffffff')).toBeGreaterThanOrEqual(4.5);
  });
  it('declares touch size and visible keyboard focus for disclosure controls',()=>{
    expect(css).toContain('button{min-height:44px}');
    expect(css).toContain('.disclosure summary:focus-visible');
  });
});
