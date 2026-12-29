/** The questions file, with its table and no questions yet (the parser reads the header). */
export function questions(): string {
  return `# Perguntas em aberto

Perguntas que mudam o que construímos. Em “Quem”, as iniciais de quem responde (**J** = João). Ao
responder, anote a data e a resposta e, se virar decisão, registre em \`decisoes.md\`. Uma resposta que
começa com \`**Parcial**\` ainda espera o resto.

Numere as perguntas em sequência (\`P1\`, \`P2\`…) e nunca reaproveite um número: as pendências das tarefas
do plano citam as perguntas por ele.

## Fecham o escopo

| # | Pergunta | Quem | Por que importa | Resposta |
|---|---|---|---|---|
`;
}
