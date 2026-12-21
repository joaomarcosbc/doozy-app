import type { Metadata } from "next";

import { ProjectForm } from "@/components/projects/project-form";

import { createProjectAction } from "../actions";

export const metadata: Metadata = { title: "Novo projeto" };

export default function NewProjectPage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 p-6">
      <h1 className="text-2xl font-semibold tracking-tight">Novo projeto</h1>
      <p className="max-w-xl text-sm text-muted-foreground">
        O projeto começa com as colunas Backlog, A fazer, Fazendo, Revisão e Feito. A chave
        identifica os cartões (ex.: <span className="font-mono">ABC-42</span>) e pode mudar depois;
        as antigas continuam valendo.
      </p>
      <ProjectForm action={createProjectAction} submitLabel="Criar projeto" />
    </main>
  );
}
