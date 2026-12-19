/** Pure UI helpers for project labels and genuinely overflowing navigation. */
export function projectCountLabel(count: number): string {
  return count === 1 ? 'Projeto' : 'Projetos';
}

export function navigationOverflows(scrollWidth: number, clientWidth: number): boolean {
  return scrollWidth > clientWidth + 1;
}
