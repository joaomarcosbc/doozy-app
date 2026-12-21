# Plano de Implementação por Prompts — Horta Comunitária

> Plano fictício, escrito para os testes do parser. Nada aqui é de um projeto real.

## 0. Como usar este documento

Cada tarefa traz um **Prompt:** para colar num agente e critérios como:

- [ ] Este item está fora de uma tarefa e não conta.

## Layout do repositório de código

```
horta/
### T9.9 — Isto está dentro de um bloco de código
  api/
  web/
```

---

## FASE 0 — Fundação

### T0.1 — Esqueleto do app
**Status:** FEITO 03/02/2026. PR #1. Notas:
- O app nasceu com o gerador padrão.
- O CI roda lint e testes.
**Depende de:** —
**Prompt:**
> Crie o esqueleto do app da horta com uma página inicial que diz "Olá, horta".
> Configure lint, testes e CI.

**Critérios de aceite:**
- [x] A página inicial abre.
- [x] A integração contínua passa.

### T0.2 — Banco de dados
**Depende de:** T0.1
**Prompt:**
> Modele canteiros, plantas e regas. Gere as migrations.

**Critérios de aceite:**
- [x] O banco novo já nasce com as tabelas.
- [ ] Um teste recusa rega sem canteiro.

**Como ficou:**
- Regas guardam o volume em litros.
- Plantas têm nome popular e científico.

> ⚠️ **PENDÊNCIA:** quem pode apagar um canteiro? Ver P3.

---

## FASE 1 — Canteiros

### S1.1 — Spike: sensor de umidade
**Depende de:** T0.2
**Prompt:**
> Descubra se o sensor barato de umidade do solo dá leituras estáveis por uma semana.

**Critérios de aceite:**
- [x] Relatório com as leituras de 7 dias.

**Origem:** pedido da reunião de vizinhos.

### T1.1 — Cadastro de canteiros
**Depende de:** T0.1, S1.1
**Prompt:**
> Tela para cadastrar canteiros com nome, tamanho e responsável.

**Critérios de aceite:**
- [ ] Criar, editar e arquivar canteiros.
- [ ] Busca por nome.

Um parágrafo solto vira nota.

### T1.10 — Relatório de regas
**Depende de:** T1.1
**Prompt:**
> Relatório semanal de regas por canteiro.

**Critérios de aceite:**
- [ ] Total de litros por canteiro na semana.

---

## Apêndice A — Pendências por tarefa

| Tarefa | Pendência |
|---|---|
| T0.2 | P3 — quem apaga canteiro |
