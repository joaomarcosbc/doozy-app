import { apiRoute } from "@/server/api/next";

export const { DELETE, PATCH } = apiRoute("/projects/{key}/columns/{id}");
