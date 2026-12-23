import { http } from "./http";

export type RepairStatus = "pending" | "done";

export interface Repair {
  id: string;
  bike: string;
  customer: string;
  status: RepairStatus;
  notes: string;
}

export const repairsApi = {
  list: () => http.get<Repair[]>("/repairs"),
  get: (id: string) => http.get<Repair>(`/repairs/${id}`),
  create: (repair: Pick<Repair, "bike" | "customer">) => http.post<Repair>("/repairs", repair),
  finish: (repair: Repair) => http.put<Repair>(`/repairs/${repair.id}`, { ...repair, status: "done" }),
  remove: (id: string) => http.delete(`/repairs/${id}`),
};
