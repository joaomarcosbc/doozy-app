import { errorBody } from "@/server/http/errors";
import { notFound } from "@/server/services/errors";

/** Anything else under /api/v1: the API's error format, not the app's HTML 404. */
function missing(req: Request): Response {
  const { pathname } = new URL(req.url);
  return Response.json(errorBody(notFound("endpoint", `${req.method} ${pathname}`)), {
    status: 404,
  });
}

export { missing as DELETE, missing as GET, missing as PATCH, missing as POST, missing as PUT };
