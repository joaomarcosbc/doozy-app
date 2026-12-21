# Plano de Implementação por Prompts — Feira do Bairro

> Plano fictício com as variações de formato que o parser precisa aceitar.

## 1. Decisões técnicas assumidas

Texto fora de fase.

## FASE 0 — Fundação

### T0.1 — Projeto base — ✅ FEITA (14/03/2026, registrada em 20/03/2026)
**Depende de:** —
**Prompt:**
> Crie o projeto base da feira.

**Critérios de aceite:**
- [X] O projeto sobe.

**Como ficou** (registrado depois, a partir do código):
- O comando de subir mudou de nome.

> **Pendência aberta (fundação):** falta um alvo de lint.

### T0.2 — Configuração
**Status:** feito 02/04/2026, sem pendências.
**Depende de:** T0.1.
**Prompt:**

> Leia a configuração do ambiente.
>
> - Porta HTTP.
> - URL do banco.

**Critérios de aceite:**
- [x] A configuração inválida recusa a subida.

### T0.3 — Autenticação
**Status:** PARCIAL 05/04/2026, bloqueada pela P7. Nenhum critério cumprido.
**Depende de:** T0.2
**Prompt:**
Implemente login por e-mail com link mágico.
Sem senha.

**Critérios de aceite:**
- [ ] Login por link funciona; o link vale por 15 minutos e só
      uma vez.
- [ ] Logout apaga a sessão.

- [ ] Item que vem depois de uma linha em branco.
- Item sem caixa de marcar.

⚠️ **PENDÊNCIA P7:** provedor de e-mail transacional.

### T0.4 — Publicação — ✅ FEITA (10/04/2026)
**Status:** PREPARADA, NÃO EXECUTADA (10/04/2026). Nada foi publicado.
**Depende de:** T0.1–T0.3
**Prompt:**
> Publique o app num servidor de homologação.

**Critérios de aceite:**
- [ ] Homologação no ar.

---

## FASE 1 — Barracas

A fase das barracas começa depois da fundação.

**Estado em 01/05/2026:** T1.1 implementada em branch local.

### T1.1 — Cadastro de barracas
**Depende de:** Fase 0
**Prompt:**
> Cadastro de barracas com nome e dono.

**Critérios de aceite:**
- [ ] Criar e editar barracas.

> **Não visto:** a tela no celular.
>
> ⚠️ **PENDÊNCIA:** a barraca pode ter dois donos?
> Pergunta aberta com a associação.
>
> Isto continua a pendência.
>
> **Atualização (03/05/2026):** isto é uma nota.

#### Detalhes

Um subtítulo dentro da tarefa vira nota.

```text
### T9.1 — dentro de código
**Prompt:**
> também dentro de código
```

### T1.2 — Mapa da feira
**Depende de:** T1.1,
  T0.2 e T7.7
**Prompt:**
> Mapa com a posição de cada barraca.

**Critérios de aceite:**
- [ ] O mapa mostra todas as barracas.

### T1.2b — Mapa impresso — condicional
**Depende de:** T1.2 · **Só se a associação pedir**
**Prompt:**
> Versão para imprimir do mapa.

**Critérios de aceite:**
- [ ] PDF em A4.

## FASE 2 — Piloto

### T2.1 — Feira piloto
**Depende de:** Fases 0 e 1
**O que fazer:** uma feira de teste num sábado; anotar o que deu errado.

**Critérios de aceite:**
- [ ] Feira realizada.

### T2.2 — Segunda feira
**Depende de:** T2.1 (repetir o piloto) e/ou T1.2b (com mapa)
**Prompt:**

**Critérios de aceite:**

### T2.3 — Verificação final
**Depende de:** todas
**Prompt:** Rode a lista de verificação inteira
e escreva o relatório.

**Critérios de aceite:**
- [ ] Relatório entregue.

### T2.4 — Dependência estranha
**Depende de:** quando der
**Prompt:**
> Algo.
**Critérios de aceite:**
- [ ] Algo feito.

## Notas soltas

### T8.1 — Tarefa fora de fase
**Prompt:**
> Uma tarefa que não está numa fase.

## T5.5 — Título de nível errado

### T6 — Sem número de tarefa
