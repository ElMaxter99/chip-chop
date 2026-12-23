import { http } from "@/api/http";
import { useQuery } from "@/api/useQuery";

interface Totals { pending: number; done: number }

export default function Stats() {
  const { data } = useQuery(() => http.get<Totals>("/stats"), "stats");
  return (
    <section>
      <h1>Resumen</h1>
      <dl className="card">
        <dt>Pendientes</dt>
        <dd>{data?.pending ?? "…"}</dd>
        <dt>Terminadas</dt>
        <dd>{data?.done ?? "…"}</dd>
      </dl>
    </section>
  );
}
