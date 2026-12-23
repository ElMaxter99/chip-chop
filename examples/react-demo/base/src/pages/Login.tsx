import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { PATHS } from "@/paths";
import { useSession } from "@/session";

export function Login() {
  const { signIn } = useSession();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [failed, setFailed] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await signIn(email, password);
      navigate(PATHS.repairs);
    } catch {
      setFailed(true);
    }
  };

  return (
    <form className="card" onSubmit={submit}>
      <h1>Entrar</h1>
      <label>Correo <input id="email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
      <label>Contraseña <input id="password" type="password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
      {failed && <p role="alert">No hemos podido entrar</p>}
      <button type="submit">Entrar</button>
    </form>
  );
}
