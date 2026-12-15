// Preferencias guardadas en ESTE navegador, por cuenta: dos personas que usan el mismo navegador no heredan los
// montos de un clic, el teclado del Instant Trade ni el alcance de las órdenes rápidas. Sin cuenta (aún cargando la
// sesión) no hay clave: se usan los valores por defecto y no se guarda nada.
export const userKey = (uid: string | null | undefined, key: string) => (uid ? `nebula.u.${uid}.${key.replace(/^nebula\./, "")}` : null);
