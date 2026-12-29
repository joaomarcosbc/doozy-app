import { code, oneLine, type BrainTemplateContext } from "./context";

export function agents({ name, key }: BrainTemplateContext): string {
  const title = oneLine(name);
  return `# AGENTS.md — ${title} Brain

Instruções para agentes (Claude Code, Codex, Cursor…) que abrem este repositório.

## O que este repo é

A base de conhecimento do ${title} (${code(key)} no Doozy). **Não há código aqui.** Leia este repo para saber
*o que* construir e *por quê*. O *como* fica no \`CLAUDE.md\` do repo do app.

## Antes de planejar ou codar

1. Leia o \`README.md\`, para o mapa do repo.
2. Confira \`produto/Plano-Implementacao.md\`, que é o documento canônico do que vem a seguir.
3. Antes de propor arquitetura, confira \`arquitetura/adr/\` e \`decisoes.md\` para não reabrir uma decisão
   fechada.
4. Veja \`operacao/perguntas-em-aberto.md\`: uma tarefa com pendência espera a resposta.

## Regras de escrita

- **Uma decisão = um ADR** em \`arquitetura/adr/NNNN-slug.md\`, numeração sequencial, com
  Status / Data / Contexto / Decisão / Consequências. ADR aceito **não se reescreve**: crie outro que o
  substitui e marque o antigo como \`Substituído por ADR-NNNN\`. ADR **Proposto** ainda pode ser editado.
- Registre toda decisão em \`decisoes.md\` (uma linha, mais recente no topo), com ou sem ADR.
- Datas sempre absolutas (\`dd/mm/aaaa\`).
- Não duplique conteúdo entre este repo e o \`CLAUDE.md\` do código: referencie.
- Conteúdo de produto em PT-BR; código e identificadores em inglês.
- Pergunta respondida em \`operacao/perguntas-em-aberto.md\`: anote data e resposta na coluna
  “Resposta” e, se virar decisão, registre em \`decisoes.md\`.
- Tarefa concluída no plano: escreva \`**Status:** FEITO dd/mm/aaaa\` nela.

## Cuidado

- Nada de tokens, senhas, chaves ou dados pessoais neste repo.
- Se o repo do app for público, nada deste brain vai para lá sem revisão.
`;
}
