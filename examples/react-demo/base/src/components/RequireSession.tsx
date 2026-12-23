import { Navigate, Outlet } from "react-router";
import { PATHS } from "@/paths";
import { useSession } from "@/session";

export function RequireSession() {
  const { session, loading } = useSession();
  if (loading) return <p role="status">Cargando…</p>;
  return session ? <Outlet /> : <Navigate to={PATHS.login} replace />;
}
