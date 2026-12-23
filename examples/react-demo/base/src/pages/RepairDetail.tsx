import { useState } from "react";
import { useNavigate, useParams } from "react-router";
import { repairsApi } from "@/api/repairs";
import { useQuery } from "@/api/useQuery";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { PATHS } from "@/paths";

export function RepairDetail() {
  const { repairId = "" } = useParams();
  const navigate = useNavigate();
  const { data: repair, error, setData } = useQuery(() => repairsApi.get(repairId), repairId);
  const [asking, setAsking] = useState(false);

  const finish = async () => setData(await repairsApi.finish(repairId));
  const remove = async () => {
    await repairsApi.remove(repairId);
    navigate(PATHS.repairs);
  };

  if (error) return <p role="alert">Esta reparación no existe</p>;
  if (!repair) return <p role="status">Cargando…</p>;
  return (
    <article className="card">
      <h1>{repair.bike}</h1>
      <p>Cliente: {repair.customer}</p>
      <p>{repair.notes}</p>
      <p>Estado: {repair.status === "done" ? "Terminada" : "Pendiente"}</p>
      {repair.status === "pending" && <button type="button" onClick={finish}>Marcar como terminada</button>}
      <button type="button" className="danger" onClick={() => setAsking(true)}>Eliminar</button>
      {asking && <ConfirmDialog title="¿Eliminar la reparación?" action="Sí, eliminar" onConfirm={remove} onCancel={() => setAsking(false)} />}
    </article>
  );
}
