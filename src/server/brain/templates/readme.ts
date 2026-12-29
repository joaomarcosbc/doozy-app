import { code, oneLine, type BrainTemplateContext } from "./context";

export function readme({ name, key, date, brainRepo, appRepo }: BrainTemplateContext): string {
  const title = oneLine(name);
  return `# ${title} — Brain

Repositório de **conhecimento** do projeto ${title} (${code(key)} no Doozy). Fica separado do código de
propósito: o código muda o tempo todo, o conhecimento não deve entrar em conflito de merge na troca de
branch e precisa sobreviver à troca de agente ou de ferramenta.

**Este repo é a fonte da verdade de produto, arquitetura e decisões.**
Se algo aqui divergir de um \`CLAUDE.md\` do repositório de código, **este repo vence**.

> Criado em ${date} pelo Doozy, a partir do modelo de brain. Preencha cada arquivo à medida que o projeto
> andar; nada aqui foi gerado por IA.

## O projeto em uma frase

_Escreva aqui, em uma ou duas frases, o que o projeto é e para quem._

## Repositórios

- Brain (este repo): ${code(brainRepo)}. O *o que* e o *por quê*.
- Código: ${appRepo ? code(appRepo) : "_a definir_"}. O *como* fica no \`CLAUDE.md\` de lá.

Referencie este repo por **caminho absoluto** na sua máquina (por exemplo \`~/dev/<projeto>/brain\`):
worktrees ficam fora da pasta, e um \`../brain\` quebra.

## Mapa

| Preciso de… | Onde |
|---|---|
| Regras para agentes que abrem este repo | \`AGENTS.md\` |
| O que fazer em seguida (documento único de execução) | \`produto/Plano-Implementacao.md\` |
| Por que decidimos X | \`arquitetura/adr/\` e \`decisoes.md\` |
| Perguntas que mudam o escopo | \`operacao/perguntas-em-aberto.md\` |
| Vocabulário do domínio | \`dominio/glossario.md\` |

## O que NÃO vive aqui

- Código, CI, configuração de deploy: ficam no repo do app.
- Convenções de build e teste: ficam no \`CLAUDE.md\` do app.
- Tokens, chaves de API, \`.env\`: em lugar nenhum do Git.
`;
}

/**
 * The README committed first when the repo has no commit yet (GitHub's Git Data API refuses an
 * empty repo); the pull request replaces it with the real one.
 */
export function placeholderReadme({ name }: Pick<BrainTemplateContext, "name">): string {
  return `# ${oneLine(name)} — Brain

Em criação pelo Doozy: o conteúdo chega num pull request.
`;
}
