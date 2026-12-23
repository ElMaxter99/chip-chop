import { useEffect, useState } from "react";

/** Loads when the key changes. */
export function useQuery<T>(load: () => Promise<T>, key: string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let current = true;
    load().then((d) => current && setData(d), () => current && setError(true));
    return () => { current = false; };
  }, [key]);
  return { data, error, setData };
}
