import { apiRoute } from "@/server/api/next";

/** A review reads GitHub and calls the model (T3.6): room for both. */
export const maxDuration = 300;

export const { POST } = apiRoute("/tasks/{ref}/review");
