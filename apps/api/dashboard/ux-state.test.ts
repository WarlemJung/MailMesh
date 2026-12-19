import { describe, expect, it } from 'vitest';
import { projectCountLabel, navigationOverflows } from './ux-state.js';

describe('dashboard final QA polish',()=>{
  it('uses singular for a single project and plural for zero or multiple projects',()=>{
    expect(projectCountLabel(0)).toBe('Projetos');
    expect(projectCountLabel(1)).toBe('Projeto');
    expect(projectCountLabel(2)).toBe('Projetos');
  });
  it('does not suggest scrolling when navigation fits at 600px',()=>{
    expect(navigationOverflows(550,600)).toBe(false);
    expect(navigationOverflows(600,600)).toBe(false);
    expect(navigationOverflows(601,600)).toBe(false);
  });
  it('shows the hint only when the tabs actually overflow horizontally',()=>{
    expect(navigationOverflows(602,600)).toBe(true);
    expect(navigationOverflows(570,360)).toBe(true);
  });
});
