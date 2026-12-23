import { useNavigate } from "react-router";
import { repairsApi } from "@/api/repairs";
import { repairPath } from "@/paths";

export function RepairForm() {
  const navigate = useNavigate();

  async function save(form: FormData) {
    const repair = await repairsApi.create({ bike: String(form.get("bike")), customer: String(form.get("customer")) });
    navigate(repairPath(repair.id));
  }

  return (
    <form className="card" action={save}>
      <h1>Nueva reparación</h1>
      <label>Bicicleta <input name="bike" required /></label>
      <label>Cliente <input name="customer" required /></label>
      <button type="submit">Guardar</button>
    </form>
  );
}
