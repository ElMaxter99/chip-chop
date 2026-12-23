import { NavLink, Outlet, useNavigate } from "react-router";
import { PATHS } from "@/paths";
import { useSession } from "@/session";

const LINKS = [
  { to: PATHS.repairs, label: "Reparaciones" },
  { to: PATHS.customers, label: "Clientes" },
  { to: PATHS.stats, label: "Resumen" },
];

export function Layout() {
  const { session, signOut } = useSession();
  const navigate = useNavigate();

  async function leave() {
    await signOut();
    navigate(PATHS.login);
  }

  return (
    <>
      <header className="bar">
        <strong>Taller</strong>
        <nav aria-label="Principal">
          {LINKS.map((link) => (
            <NavLink key={link.to} to={link.to}>{link.label}</NavLink>
          ))}
        </nav>
        <span>{session?.name}</span>
        <button type="button" onClick={leave}>Salir</button>
      </header>
      <main>
        <Outlet />
      </main>
    </>
  );
}
