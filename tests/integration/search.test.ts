import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { comments } from "@/server/db/schema";
import type { ServiceContext } from "@/server/services/context";
import { createProject, updateProject } from "@/server/services/projects";
import { searchTasks } from "@/server/services/search";
import { archiveTask, createTask, updateTask } from "@/server/services/tasks";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const READER: Actor = { type: "agent", id: "t-r", name: "leitor", scope: "read" };
const svc = (actor: Actor = JOAO): ServiceContext => ({ db: testDb.db, actor });

const titles = (results: Array<{ title: string }>) => results.map((r) => r.title);

describe("search", () => {
  it('"migracao" finds "Migração", in title, description and comments', async () => {
    await createProject(svc(), { key: "SRA", name: "Busca" });
    await createTask(svc(), { project: "SRA", title: "Migração do banco" });
    const inDescription = await createTask(svc(), {
      project: "SRA",
      title: "Outro cartão",
      descriptionMd: "Antes da **migração**, faça o backup.",
    });
    const inComment = await createTask(svc(), { project: "SRA", title: "Terceiro" });
    await testDb.db.insert(comments).values({
      taskId: inComment.id,
      bodyMd: "Lembrar da MIGRAÇÃO de dados",
      actorType: "user",
      actorId: "u-joao",
      actorName: "João",
    });
    await createTask(svc(), { project: "SRA", title: "Nada a ver" });

    const found = await searchTasks(svc(READER), { q: "migracao", project: "SRA" });
    expect(titles(found)).toEqual(["Migração do banco", "Outro cartão", "Terceiro"]); // title first
    expect(found.find((r) => r.id === inDescription.id)?.snippet).toContain("⟦migração⟧");
    expect(found.find((r) => r.id === inComment.id)?.snippet).toContain("⟦MIGRAÇÃO⟧");
    // While typing: the last word is a prefix.
    expect(titles(await searchTasks(svc(), { q: "migr", project: "SRA" }))).toHaveLength(3);
    expect(titles(await searchTasks(svc(), { q: "banco migr", project: "SRA" }))).toEqual([
      "Migração do banco",
    ]);
  });

  it("sca-42 finds SCA-42, also through an old key, and INBOX-N", async () => {
    await createProject(svc(), { key: "SCA", name: "Ref" });
    for (let i = 1; i <= 42; i++) await createTask(svc(), { project: "SCA", title: `cartão ${i}` });
    const [first] = await searchTasks(svc(), { q: "sca-42" });
    expect(first).toMatchObject({ ref: "SCA-42", title: "cartão 42", exact: true });
    expect(first.href).toBe("/projects/SCA/tasks/42");

    await updateProject(svc(), "SCA", { key: "SCB" });
    const [renamed] = await searchTasks(svc(), { q: "sca-42" });
    expect(renamed).toMatchObject({ ref: "SCB-42", exact: true });
    // The exact card obeys the filters too.
    expect((await searchTasks(svc(), { q: "sca-42", status: "done" })).some((r) => r.exact)).toBe(
      false,
    );
    expect(await searchTasks(svc(), { q: "sca-42", archived: "only" })).toEqual([]);
    const [filtered] = await searchTasks(svc(), {
      q: "sca-42",
      project: "SCB",
      archived: "exclude",
    });
    expect(filtered).toMatchObject({ ref: "SCB-42", exact: true });

    const loose = await createTask(svc(), { title: "solto na inbox" });
    const [inbox] = await searchTasks(svc(), { q: `inbox-${loose.inboxNumber}` });
    expect(inbox).toMatchObject({ id: loose.id, href: `/inbox/${loose.inboxNumber}` });
  });

  it("filters by project, status, priority, label and archived", async () => {
    await createProject(svc(), { key: "SRF", name: "Filtros" });
    await createProject(svc(), { key: "SRG", name: "Outro" });
    const a = await createTask(svc(), { project: "SRF", title: "relatório A", priority: "high" });
    await createTask(svc(), { project: "SRF", title: "relatório B", status: "done" });
    await createTask(svc(), { project: "SRG", title: "relatório C" });
    await updateTask(svc(), a.id, { labels: ["Cliente"] });
    const archived = await createTask(svc(), { project: "SRF", title: "relatório velho" });
    await archiveTask(svc(), archived.id);

    const q = "relatorio";
    expect(titles(await searchTasks(svc(), { q, project: "SRG" }))).toEqual(["relatório C"]);
    expect(titles(await searchTasks(svc(), { q, project: "SRF", status: "done" }))).toEqual([
      "relatório B",
    ]);
    expect(titles(await searchTasks(svc(), { q, priority: "high" }))).toEqual(["relatório A"]);
    expect(titles(await searchTasks(svc(), { q, label: "cliente" }))).toEqual(["relatório A"]);
    // Archived cards stay in search (RF-10), marked; they can be left out or asked for alone.
    const all = await searchTasks(svc(), { q, project: "SRF" });
    expect(all.find((r) => r.id === archived.id)?.archived).toBe(true);
    expect(
      titles(await searchTasks(svc(), { q, project: "SRF", archived: "exclude" })),
    ).not.toContain("relatório velho");
    expect(titles(await searchTasks(svc(), { q, project: "SRF", archived: "only" }))).toEqual([
      "relatório velho",
    ]);
    // Filters alone list cards; nothing at all lists nothing.
    expect(await searchTasks(svc(), { project: "SRF", status: "done" })).toHaveLength(1);
    expect(await searchTasks(svc(), {})).toEqual([]);
    expect(await searchTasks(svc(), { q, project: "NOPE" })).toEqual([]);
  });

  it("odd input is just text: quotes, operators, %, accents only", async () => {
    await createProject(svc(), { key: "SRH", name: "Entrada" });
    await createTask(svc(), { project: "SRH", title: "100% pronto" });
    for (const q of ["a & b | !c", "'\"():*", "%", "____", "çãõ"]) {
      await expect(searchTasks(svc(), { q, project: "SRH" })).resolves.toBeInstanceOf(Array);
    }
    expect(titles(await searchTasks(svc(), { q: "100%", project: "SRH" }))).toEqual([
      "100% pronto",
    ]);
    expect(titles(await searchTasks(svc(), { q: "%", project: "SRH" }))).toEqual(["100% pronto"]);
    expect(await searchTasks(svc(), { q: "____", project: "SRH" })).toEqual([]);
  });
});
