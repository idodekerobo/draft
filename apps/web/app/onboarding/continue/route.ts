import { NextResponse } from "next/server";

/** Exchanges the one-time continuation secret for an HTTP-only cookie, then drops it from the URL. */
export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get("token");
  const response = NextResponse.redirect(new URL("/onboarding", request.url));
  if (token) {
    response.cookies.set("draft_onboarding", token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/onboarding",
      maxAge: 60 * 60 * 24,
    });
  }
  return response;
}
