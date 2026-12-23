import { http } from "@/api/http";
import { useQuery } from "@/api/useQuery";

interface Customer { id: string; name: string }

export function Customers() {
  const { data } = useQuery(() => http.get<Customer[]>("/customers"), "customers");
  return (
    <section>
      <h1>Clientes</h1>
      <ul className="list">
        {data?.map((customer) => <li key={customer.id}>{customer.name}</li>)}
      </ul>
    </section>
  );
}
