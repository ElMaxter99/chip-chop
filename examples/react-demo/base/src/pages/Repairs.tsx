import { useState } from "react";
import { Link } from "react-router";
import { repairsApi } from "@/api/repairs";
import { useQuery } from "@/api/useQuery";
import { PATHS, repairPath } from "@/paths";

export function Repairs() {
  const { data, error } = useQuery(repairsApi.list, "repairs");
  const [text, setText] = useState("");
  const found = data?.filter((r) => `${r.bike} ${r.customer}`.toLowerCase().includes(text.toLowerCase()));

  return (
    <section>
      <h1>Reparaciones</h1>
      <div className="tools">
        <input type="search" aria-label="Buscar reparación" value={text} onChange={(e) => setText(e.target.value)} />
        <Link className="button" to={`${PATHS.repairs}/new`}>Nueva reparación</Link>
      </div>
      {error && <p role="alert">No se han podido cargar las reparaciones</p>}
      {found?.length === 0 && <p>No hay reparaciones</p>}
      <ul className="list">
        {found?.map((repair) => (
          <li key={repair.id}>
            <Link to={repairPath(repair.id)}>{repair.bike}</Link>
            <span>{repair.customer}</span>
            <span className={`tag ${repair.status}`}>{repair.status === "done" ? "Terminada" : "Pendiente"}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
