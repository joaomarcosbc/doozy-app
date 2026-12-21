import { apiRoute } from "@/server/api/next";

export const { DELETE, GET, PATCH } = apiRoute("/tasks/{ref}");
