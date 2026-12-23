import { lazy, Suspense } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { Layout } from "@/components/Layout";
import { RequireSession } from "@/components/RequireSession";
import { Customers } from "@/pages/Customers";
import { Login } from "@/pages/Login";
import { NotFound } from "@/pages/NotFound";
import { RepairDetail } from "@/pages/RepairDetail";
import { RepairForm } from "@/pages/RepairForm";
import { Repairs } from "@/pages/Repairs";
import { PATHS } from "@/paths";

const Stats = lazy(() => import("@/pages/Stats"));

export function App() {
  return (
    <BrowserRouter>
      <Suspense fallback={<p role="status">Cargando…</p>}>
        <Routes>
          <Route path={PATHS.login} element={<Login />} />
          <Route element={<RequireSession />}>
            <Route element={<Layout />}>
              <Route index element={<Navigate to={PATHS.repairs} replace />} />
              <Route path={PATHS.repairs}>
                <Route index element={<Repairs />} />
                <Route path="new" element={<RepairForm />} />
                <Route path=":repairId" element={<RepairDetail />} />
              </Route>
              <Route path={PATHS.customers} element={<Customers />} />
              <Route path={PATHS.stats} element={<Stats />} />
            </Route>
          </Route>
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}
