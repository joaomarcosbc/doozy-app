import type { BrainTemplateContext } from "./context";

/** The log starts with the brain's own decision, ADR-0001 (the brain pattern: every decision has a line). */
export function decisions({ date }: BrainTemplateContext): string {
  return `# Log de decisões

Uma linha por decisão, mais recente no topo. O detalhe fica no ADR. Datas sempre absolutas.

| Data | Decisão | ADR |
|---|---|---|
| ${date} | **Conhecimento em repositório próprio**: produto, plano, ADRs e decisões ficam neste brain, separados do código | [ADR-0001](arquitetura/adr/0001-brain-repo.md) |
`;
}
