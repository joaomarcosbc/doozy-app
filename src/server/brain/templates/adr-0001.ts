import { code, oneLine, type BrainTemplateContext } from "./context";

export function adrBrainRepo({ name, date, brainRepo, appRepo }: BrainTemplateContext): string {
  return `# ADR-0001 — Conhecimento em repositório próprio (brain repo)

- **Status:** Aceito
- **Data:** ${date}

## Contexto

O ${oneLine(name)} precisa de um lugar para o *o que* e o *por quê* (produto, plano de implementação,
decisões e perguntas) que qualquer agente consiga ler, que sobreviva à troca de ferramenta e que não entre
em conflito de merge com o código entre worktrees.

## Decisão

- ${code(brainRepo)} é o repositório de conhecimento do projeto (o brain).
- ${appRepo ? `${code(appRepo)} é o repositório de código.` : "O código fica em outro repositório, a definir."}
- Os dois são referenciados por **caminho absoluto** na máquina de quem trabalha.
- O brain responde *o que* e *por quê*; o \`CLAUDE.md\` do app responde *como*.

## Consequências

- Se o brain e um \`CLAUDE.md\` divergirem, o brain vence.
- Toda decisão nova vira uma linha em \`decisoes.md\` e, se for estrutural, um ADR.
- O Doozy lê o plano, as perguntas e as decisões deste repo na branch padrão.
`;
}
