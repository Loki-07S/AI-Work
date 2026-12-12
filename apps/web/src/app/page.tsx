import { redirect } from "next/navigation";
import { getServerNavMe } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const me = await getServerNavMe();
  redirect(me ? "/team" : "/login");
}
