import { oneLine, type BrainTemplateContext } from "./context";

/**
 * The plan, in the format the plan parser reads, with one starter task (writing the PRD and the
 * real phases): the import refuses a plan without tasks, and this one must import cleanly as soon
 * as the PR is merged. It is also the model for the tasks that follow.
 */
export function plan({ name, date }: BrainTemplateContext): string {
  return `# Plano de Implementação por Prompts — ${oneLine(name)}

**Versão:** 0.1 — ${date}
**Objetivo:** levar o projeto do zero ao primeiro uso em tarefas pequenas e ordenadas. Cada tarefa tem um
**prompt pronto para colar** num agente de código, **critérios de aceite** verificáveis e **dependências**.

Este documento segue o formato que o Doozy importa: cada tarefa vira um cartão do projeto.

---

## 0. Como usar este documento

1. Execute as fases na ordem. Dentro de uma fase, siga as dependências.
2. Cada tarefa é atômica: só passe adiante com os critérios cumpridos e os testes passando.
3. Ao concluir, escreva \`**Status:** FEITO dd/mm/aaaa\` na tarefa e registre as decisões em
   \`../decisoes.md\`.
4. Onde a tarefa depende de uma resposta, abra um bloco de pendência citando a pergunta (\`P1\`) de
   \`../operacao/perguntas-em-aberto.md\`.
5. Uma tarefa é um título \`### T<fase>.<n> — Título\` dentro de uma fase (\`## FASE <n> — Título\`), com
   \`**Depende de:**\`, \`**Prompt:**\` (em citação) e \`**Critérios de aceite:**\` (caixas de seleção), como a
   T0.1 abaixo.

---

## FASE 0 — Fundação

### T0.1 — Escrever o PRD e as fases do plano
**Depende de:** —
**Prompt:**
> Leia o \`README.md\` e o \`AGENTS.md\` deste brain. Escreva o PRD do projeto em \`produto/PRD.md\`
> (problema, para quem, requisitos e o que fica de fora) e, a partir dele, as fases e as tarefas deste
> plano, no formato desta tarefa. Registre as decisões em \`decisoes.md\` e as dúvidas em
> \`operacao/perguntas-em-aberto.md\`.

**Critérios de aceite:**
- [ ] \`produto/PRD.md\` escrito e revisado.
- [ ] O plano tem ao menos uma fase com tarefas além desta.
`;
}
