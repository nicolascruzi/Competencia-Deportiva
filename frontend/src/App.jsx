import { useCallback, useEffect, useRef, useState, Component } from 'react';
import { BrowserRouter } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { LoadingProvider } from './context/LoadingContext';
import Login from './pages/Login';
import CompetenciaDetalle from './pages/CompetenciaDetalle';
import MisActividades from './pages/MisActividades';
import FeedGrupal from './pages/FeedGrupal';
import MiPerfil from './pages/MiPerfil';
import SemanaPanel from './pages/SemanaPanel';
import AdminPanel from './pages/AdminPanel';
import SinCompetencia from './components/SinCompetencia';
import ProfileSettingsSheet from './components/ProfileSettingsSheet';
import Nav from './components/Nav';
import BottomTabBar from './components/BottomTabBar';
import ActivityModal from './components/ActivityModal';
import ActivityToast from './components/ActivityToast';
import CrearCompetenciaModal from './components/CrearCompetenciaModal';
import HistorialCompetenciasSheet from './components/HistorialCompetenciasSheet';
import NuevaCompetenciaSheet from './components/NuevaCompetenciaSheet';
import GrupoDetalle from './pages/GrupoDetalle';
import OnboardingModal from './components/OnboardingModal';
import PullToRefreshIndicator from './components/PullToRefreshIndicator';
import { usePullToRefresh } from './hooks/usePullToRefresh';
import { usePushNotifications } from './hooks/usePushNotifications';
import { getGrupo, salirDeGrupo, borrarGrupo } from './api/grupos';
import { getActividades } from './api/actividades';
import { useLoading } from './context/LoadingContext';
import { NotificationProvider } from './context/NotificationContext';

class ErrorBoundary extends Component {
  constructor(p) { super(p); this.state = { err: null }; }
  static getDerivedStateFromError(err) { return { err }; }
  render() {
    if (this.state.err) return (
      <div style={{ padding:32, color:'#ff6b6b', fontFamily:'monospace', fontSize:13 }}>
        <b>Error:</b> {this.state.err.message}
        <br/><br/>
        <button onClick={() => { localStorage.removeItem('lastGrupoId'); window.location.reload(); }}
          style={{ background:'#333', color:'#fff', border:'none', padding:'8px 16px', borderRadius:8, cursor:'pointer' }}>
          Limpiar y recargar
        </button>
      </div>
    );
    return this.props.children;
  }
}

// tabs: 'ranking' | 'calendario' | 'actividades' | 'feed' | 'perfil'

const TAB_ORDER = ['ranking', 'calendario', 'feed', 'actividades', 'perfil'];

const PTR_THRESHOLD = 60;

// Wrapper por tab: detecta el gesto, baja el contenido y notifica al padre
function PullToRefreshTab({ active, onRefresh, onPullChange, scrollToTopSignal, children }) {
  const { containerRef, pullY, refreshing } = usePullToRefresh(onRefresh, active);

  // Scroll al top cuando llega la señal (tap en tab ya activo)
  useEffect(() => {
    if (!scrollToTopSignal) return;
    containerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [scrollToTopSignal]);
  const [closing, setClosing]  = useState(false);
  const prevRefreshing         = useRef(false);
  const closingTimer           = useRef(null);

  // Reset completo al desactivar el tab
  useEffect(() => {
    if (!active) {
      clearTimeout(closingTimer.current);
      setClosing(false);
      prevRefreshing.current = false;
    }
  }, [active]);

  useEffect(() => {
    // Flanco descendente: refreshing true → false, iniciar animación de cierre
    if (prevRefreshing.current && !refreshing && active) {
      setClosing(true);
      clearTimeout(closingTimer.current);
      closingTimer.current = setTimeout(() => setClosing(false), 400);
    }
    prevRefreshing.current = refreshing;
  }, [refreshing, active]);

  useEffect(() => {
    onPullChange?.({ pullY, refreshing, closing });
  }, [pullY, refreshing, closing]);

  const offsetY    = refreshing || closing ? PTR_THRESHOLD : pullY;
  const transition = closing ? 'transform 0.38s cubic-bezier(0.22,1,0.36,1)' : 'none';

  return (
    <div
      ref={containerRef}
      style={{
        height: '100%',
        overflowY: 'auto',
        overflowX: 'hidden',
        WebkitOverflowScrolling: 'touch',
        transform: offsetY > 0 ? `translateY(${offsetY}px)` : 'none',
        transition,
        willChange: 'transform',
      }}
    >
      {children}
    </div>
  );
}

function AppShell() {
  const { user, loading } = useAuth();
  const { withLoading } = useLoading();
  const [actModalOpen, setActModalOpen]       = useState(false);
  const [crearOpen, setCrearOpen]             = useState(false);
  const [nuevaCompetenciaBasedOn, setNuevaCompetenciaBasedOn] = useState(null); // id de competencia finalizada, o null
  const [refreshKey, setRefreshKey]           = useState(0);
  const [grupoActivo, setGrupoActivo] = useState(null);
  const [competenciaSeleccionadaId, setCompetenciaSeleccionadaId] = useState(() => {
    const saved = localStorage.getItem('lastCompetenciaId');
    return saved ? parseInt(saved) : null;
  });
  const competenciasEnCurso = grupoActivo?.competencias_en_curso ?? [];
  // Si no hay ninguna competencia en curso (todas finalizaron), caer a la finalizada más reciente del
  // grupo en vez de dejar todo en "sin competencia" — CompetenciaDetalle detecta fecha_fin < hoy y
  // muestra el panel de resultados finales automáticamente, así el usuario igual ve algo útil.
  const competenciasFinalizadas = grupoActivo?.competencias_finalizadas_recientes ?? [];
  const competenciaActiva = competenciasEnCurso.find(c => c.id === competenciaSeleccionadaId)
    ?? competenciasEnCurso[0]
    ?? competenciasFinalizadas.find(c => c.id === competenciaSeleccionadaId)
    ?? competenciasFinalizadas[0]
    ?? null;

  function selectCompetencia(id) {
    setCompetenciaSeleccionadaId(id);
    if (id == null) localStorage.removeItem('lastCompetenciaId');
    else localStorage.setItem('lastCompetenciaId', id);
  }
  const [mainTab, setMainTab]                 = useState('ranking');
  const [compTab, setCompTab]                 = useState('ranking');
  const [forceOpenSelector, setForceOpenSelector] = useState(0);
  const [adminSheetOpen, setAdminSheetOpen]   = useState(false);
  const [equiposSheetOpen, setEquiposSheetOpen] = useState(false);
  const [semanasSheetOpen, setSemanasSheetOpen] = useState(false);
  const [configSheetOpen, setConfigSheetOpen] = useState(false);
  const [historialGrupo, setHistorialGrupo] = useState(null); // { id, soy_admin } | null
  const [detalleGrupoAbierto, setDetalleGrupoAbierto] = useState(null); // grupo (con competencias_en_curso) | null
  const [profileSettingsOpen, setProfileSettingsOpen] = useState(false);
  const [restoringComp, setRestoringComp]     = useState(true);
  const [toast, setToast]                     = useState(null); // { actividad, ptsAntes, ptsDespues }
  const [evolucionSignal, setEvolucionSignal] = useState(0);
  const [showOnboarding, setShowOnboarding]   = useState(false);
  const [ptrState, setPtrState]               = useState({ pullY: 0, refreshing: false, closing: false });
  const onPullChange = useCallback((s) => setPtrState(s), []);
  const [notifScroll, setNotifScroll] = useState(null); // { id, ts }
  const [scrollTopSignal, setScrollTopSignal] = useState({}); // { [tabId]: ts }

  // Escuchar mensajes del service worker (click en notif push con app en background)
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    function onMessage(event) {
      if (event.data?.type === 'OPEN_ACTIVIDAD' && event.data.actividadId) {
        setNotifScroll({ id: event.data.actividadId, ts: Date.now() });
        setMainTab('feed');
      }
    }
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, []);
  // Estado de mes compartido entre Ranking y Calendario
  const _now = new Date();
  const [navYear,  setNavYear]  = useState(_now.getFullYear());
  const [navMonth, setNavMonth] = useState(_now.getMonth()); // mes actual por defecto

  // Mostrar onboarding a usuarios nuevos (sin apodo ni fecha de nacimiento)
  useEffect(() => {
    if (!user) return;
    const key = `nanao_onboarding_done_${user.id}`;
    if (!localStorage.getItem(key) && !user.apodo && !user.fecha_nacimiento) {
      setShowOnboarding(true);
    }
  }, [user?.id]);

  // Pedir el permiso de notificaciones push automáticamente la primera vez que este usuario entra
  // desde este dispositivo — una sola vez por usuario/navegador, acepte o rechace, para no insistir.
  const { supported: pushSupported, subscribe: pushSubscribe } = usePushNotifications();
  useEffect(() => {
    if (!user || !pushSupported) return;
    const key = `nanao_push_prompt_shown_${user.id}`;
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, '1');
    pushSubscribe();
  }, [user?.id, pushSupported]);

  // Restaurar último grupo cuando el usuario está listo
  useEffect(() => {
    if (loading) return;
    if (!user) { setRestoringComp(false); return; }
    const savedId = localStorage.getItem('lastGrupoId');
    if (!savedId) { setRestoringComp(false); return; }
    withLoading(() =>
      getGrupo(savedId)
        .then(detalle => setGrupoActivo(detalle))
        .catch(() => localStorage.removeItem('lastGrupoId'))
    ).finally(() => setRestoringComp(false));
  }, [loading, user?.id]);

  // Si es superadmin y el tab activo no es de admin, redirigir — debe ir ANTES de los returns condicionales
  const isGlobalAdmin = user?.role === 'admin';
  useEffect(() => {
    if (isGlobalAdmin && !mainTab.startsWith('admin_') && mainTab !== 'perfil') {
      setMainTab('admin_usuarios');
    }
  }, [isGlobalAdmin]);

  if (loading || restoringComp) {
    return (
      <div style={{ minHeight:'100dvh', display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center', gap:16, background:'var(--t-ground)' }}>
        <svg width="56" height="56" viewBox="0 0 56 56" fill="none" xmlns="http://www.w3.org/2000/svg">
          <circle cx="28" cy="28" r="27" stroke="var(--t-accent)" strokeWidth="1.5" fill="rgba(255,255,255,0.04)"/>
          <path d="M31 14l-10 16h9l-5 12 12-18h-9l3-10z" fill="var(--t-accent)"/>
        </svg>
        <div style={{ fontFamily:"'Barlow Condensed', sans-serif", fontWeight:900, fontSize:28, textTransform:'uppercase', letterSpacing:'0.12em', color:'var(--t-accent)', lineHeight:1 }}>
          PURA RACHA
        </div>
        <div style={{ width:16, height:16, borderRadius:'50%', border:'2px solid var(--t-dim)', borderTopColor:'var(--t-accent)', animation:'spin 0.7s linear infinite' }} />
        <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
      </div>
    );
  }

  if (!user) return <Login />;

  async function handleSelectGrupo(g, competenciaId) {
    localStorage.setItem('lastGrupoId', g.id);
    setGrupoActivo(g);
    selectCompetencia(competenciaId ?? g.competencias_en_curso?.[0]?.id ?? null);
    setCompTab('ranking');
    try {
      const detalle = await withLoading(() => getGrupo(g.id));
      setGrupoActivo(detalle);
      selectCompetencia(competenciaId ?? detalle.competencias_en_curso?.[0]?.id ?? null);
    } catch { /* si falla, queda con los datos parciales del selector */ }
  }

  async function handleSalirGrupo(grupoId) {
    await salirDeGrupo(grupoId);
    if (grupoActivo?.id === grupoId) {
      localStorage.removeItem('lastGrupoId');
      setGrupoActivo(null);
      selectCompetencia(null);
    }
  }

  async function handleBorrarGrupo(grupoId, confirmarNombre) {
    await borrarGrupo(grupoId, confirmarNombre);
    if (grupoActivo?.id === grupoId) {
      localStorage.removeItem('lastGrupoId');
      setGrupoActivo(null);
      selectCompetencia(null);
    }
  }

  function handleGrupoRenombrado(grupoId, nombreNuevo) {
    if (grupoActivo?.id === grupoId) {
      setGrupoActivo(prev => prev ? { ...prev, nombre: nombreNuevo } : prev);
    }
  }

  function handleMainTab(id) {
    if (id === mainTab) {
      // Ya estamos en este tab — scroll al top
      setScrollTopSignal(prev => ({ ...prev, [id]: Date.now() }));
    } else {
      setMainTab(id);
    }
  }

  function handleCreated() {
    setRefreshKey(k => k + 1);
    setCrearOpen(false);
  }

  function handleCreateCompetencia() {
    setCrearOpen(true);
  }

  const isAdmin = !!(user && grupoActivo?.soy_admin);

  const tabContent = {
    ranking: competenciaActiva
      ? <CompetenciaDetalle
          key={competenciaActiva.id + compTab + '_' + refreshKey}
          competencia={competenciaActiva}
          isAdmin={isAdmin}
          tab={compTab}
          onTab={setCompTab}
          onBack={() => { localStorage.removeItem('lastGrupoId'); setGrupoActivo(null); selectCompetencia(null); }}
          onNewActivity={() => setActModalOpen(true)}
          adminSheetOpen={adminSheetOpen}
          onAdminSheetClose={() => setAdminSheetOpen(false)}
          onAdminSaved={deps => {
            setGrupoActivo(prev => ({
              ...prev,
              competencias_en_curso: prev.competencias_en_curso.map(c =>
                c.id === competenciaActiva.id ? { ...c, deportes: deps } : c
              ),
            }));
            setAdminSheetOpen(false);
          }}
          equiposSheetOpen={equiposSheetOpen}
          onEquiposSheetClose={() => setEquiposSheetOpen(false)}
          semanasSheetOpen={semanasSheetOpen}
          onSemanasSheetClose={() => setSemanasSheetOpen(false)}
          onSemanasSaved={(semanas, challenges) => {
            setGrupoActivo(prev => ({
              ...prev,
              competencias_en_curso: prev.competencias_en_curso.map(c =>
                c.id === competenciaActiva.id ? { ...c, semanas, challenges } : c
              ),
            }));
          }}
          configSheetOpen={configSheetOpen}
          onConfigSheetClose={() => setConfigSheetOpen(false)}
          onConfigSaved={actualizada => {
            setGrupoActivo(prev => ({
              ...prev,
              competencias_en_curso: prev.competencias_en_curso.map(c =>
                c.id === competenciaActiva.id ? { ...c, ...actualizada } : c
              ),
            }));
          }}
          navYear={navYear}
          navMonth={navMonth}
          onNavYear={setNavYear}
          onNavMonth={setNavMonth}
          otrasCompetenciasEnCurso={competenciasEnCurso.filter(c => c.id !== competenciaActiva.id)}
          onSelectOtraCompetencia={selectCompetencia}
          onCrearCompetencia={() => setNuevaCompetenciaBasedOn(competenciaActiva.id)}
        />
      : <SinCompetencia onOpen={() => setForceOpenSelector(n => n + 1)} />,
    calendario:  <SemanaPanel  key={(competenciaActiva?.id ?? 'noc') + '_' + refreshKey} competencia={competenciaActiva} onOpenSelector={() => setForceOpenSelector(n => n + 1)} />,
    feed:        <FeedGrupal   key={(competenciaActiva?.id ?? 'noc') + '_' + refreshKey} competencia={competenciaActiva} scrollSignal={notifScroll} />,
    actividades: <MisActividades key={refreshKey} onNewActivity={() => setActModalOpen(true)} evolucionSignal={evolucionSignal} />,
    perfil:      <MiPerfil     key={refreshKey} />,
    // Tabs de superadmin — misma instancia de AdminPanel, tab controlado por prop
    admin_usuarios:     <AdminPanel key="admin" tab="usuarios" />,
    admin_competencias: <AdminPanel key="admin" tab="competencias" />,
    admin_actividades:  <AdminPanel key="admin" tab="actividades" />,
    admin_deportes:     <AdminPanel key="admin" tab="deportes" />,
  };

  const CURRENT_TAB_ORDER = isGlobalAdmin
    ? ['admin_usuarios','admin_competencias','admin_actividades','admin_deportes','perfil']
    : TAB_ORDER;


  return (
    <NotificationProvider isLoggedIn={!!user}>
    <>
      <Nav
        onNewActivity={() => setActModalOpen(true)}
        competenciaActiva={competenciaActiva}
        competenciasEnCurso={competenciasEnCurso}
        onSelectCompetenciaActiva={selectCompetencia}
        grupoActivo={grupoActivo}
        onSelectGrupo={handleSelectGrupo}
        onCreateCompetencia={handleCreateCompetencia}
        forceOpenSelector={forceOpenSelector}
        isAdmin={isAdmin}
        onAbrirDetalleGrupo={grupo => setDetalleGrupoAbierto(grupo)}
        onHistorial={grupo => setHistorialGrupo(grupo)}
        onOpenPerfil={() => setProfileSettingsOpen(true)}
        isGlobalAdmin={isGlobalAdmin}
        onNotifClick={(actividadId) => {
          setNotifScroll({ id: actividadId, ts: Date.now() });
          setMainTab('feed');
        }}
      />

      {profileSettingsOpen && (
        <ProfileSettingsSheet onClose={() => setProfileSettingsOpen(false)} />
      )}

      {/* Indicador PTR fijo debajo de la navbar */}
      <PullToRefreshIndicator pullY={ptrState.pullY} refreshing={ptrState.refreshing} closing={ptrState.closing} />

      {/* Viewport — altura exacta de la pantalla menos navbars */}
      <div style={{
        position: 'fixed',
        top: 'calc(env(safe-area-inset-top) + 52px)',
        bottom: 'calc(env(safe-area-inset-bottom) + 60px)',
        left: 0, right: 0,
        overflow: 'hidden',
      }}>
        {CURRENT_TAB_ORDER.map((id) => {
          const isActive = id === mainTab;
          return (
            <div key={id} style={{
              position: 'absolute',
              top: 0, left: 0, width: '100%', height: '100%',
              display: isActive ? 'block' : 'none',
            }}>
              <PullToRefreshTab
                active={isActive}
                onRefresh={() => setRefreshKey(k => k + 1)}
                onPullChange={isActive ? onPullChange : undefined}
                scrollToTopSignal={scrollTopSignal[id]}
              >
                {tabContent[id]}
              </PullToRefreshTab>
            </div>
          );
        })}
      </div>

      <BottomTabBar activeTab={mainTab} onTab={handleMainTab} isGlobalAdmin={isGlobalAdmin} />

      <ActivityModal
        open={actModalOpen}
        onClose={() => setActModalOpen(false)}
        onCreated={async (actividad) => {
          setRefreshKey(k => k + 1);
          if (!actividad) return;
          // Calcular pts acumulados esta semana incluyendo la nueva actividad
          try {
            const allActs = await getActividades();
            const now = new Date();
            const day = now.getDay() === 0 ? 7 : now.getDay();
            const monDate = new Date(now); monDate.setDate(now.getDate() - (day - 1)); monDate.setHours(0,0,0,0);
            const sunDate = new Date(monDate); sunDate.setDate(monDate.getDate() + 6); sunDate.setHours(23,59,59,999);
            const actsThisWeek = (Array.isArray(allActs) ? allActs : []).filter(a => {
              const f = new Date(a.fecha + 'T12:00:00');
              return f >= monDate && f <= sunDate;
            });
            const ptsDespues = actsThisWeek.reduce((s, a) => s + parseFloat(a.puntos), 0);
            const pts_nueva  = parseFloat(actividad.puntos) || (parseFloat(actividad.minutos) * parseFloat(actividad.ponderador));
            const ptsAntes   = Math.max(0, ptsDespues - pts_nueva);
            setToast({ actividad, ptsAntes, ptsDespues });
          } catch {
            // si falla el fetch, mostrar toast sin barra semanal
            const pts_nueva = parseFloat(actividad.puntos) || (parseFloat(actividad.minutos) * parseFloat(actividad.ponderador));
            setToast({ actividad, ptsAntes: 0, ptsDespues: pts_nueva });
          }
        }}
        competenciaActiva={competenciaActiva}
      />

      {toast && (
        <ActivityToast
          actividad={toast.actividad}
          ptsAntes={toast.ptsAntes}
          ptsDespues={toast.ptsDespues}
          onClose={() => setToast(null)}
          onVerEvolucion={() => {
            setToast(null);
            setMainTab('actividades');
            // señal para que MisActividades abra subtab evolucion
            setEvolucionSignal(n => n + 1);
          }}
        />
      )}
      <CrearCompetenciaModal
        open={crearOpen}
        onClose={() => setCrearOpen(false)}
        onCreated={async resultado => {
          handleCreated();
          const grupoId = resultado.id ?? resultado.grupo_id;
          localStorage.setItem('lastGrupoId', grupoId);
          setCompTab('ranking');
          try {
            const detalle = await withLoading(() => getGrupo(grupoId));
            setGrupoActivo(detalle);
            selectCompetencia(detalle.competencias_en_curso?.[0]?.id ?? null);
          } catch { /* si falla, el usuario puede seleccionarlo de nuevo desde el selector */ }
        }}
      />

      {nuevaCompetenciaBasedOn != null && grupoActivo && (
        <NuevaCompetenciaSheet
          grupoId={grupoActivo.id}
          basedOnCompetenciaId={nuevaCompetenciaBasedOn}
          onClose={() => setNuevaCompetenciaBasedOn(null)}
          onCreated={async (competencia) => {
            setNuevaCompetenciaBasedOn(null);
            try {
              const detalle = await withLoading(() => getGrupo(grupoActivo.id));
              setGrupoActivo(detalle);
              selectCompetencia(competencia.id);
            } catch { /* si falla, el usuario puede seleccionarla de nuevo desde el selector */ }
          }}
        />
      )}

      {historialGrupo && (
        <HistorialCompetenciasSheet
          grupoId={historialGrupo.id}
          isAdmin={historialGrupo.soy_admin}
          onClose={() => setHistorialGrupo(null)}
          onCompetenciasEnCursoCambio={competenciasEnCurso => {
            if (historialGrupo.id !== grupoActivo?.id) return; // historial de otro grupo que no estoy viendo
            setGrupoActivo(prev => ({ ...prev, competencias_en_curso: competenciasEnCurso }));
            // Si la competencia seleccionada ya no está en curso (se cerró), caer a la primera disponible.
            if (!competenciasEnCurso.some(c => c.id === competenciaSeleccionadaId)) {
              selectCompetencia(competenciasEnCurso[0]?.id ?? null);
            }
            setRefreshKey(k => k + 1);
          }}
        />
      )}

      {detalleGrupoAbierto && (
        <GrupoDetalle
          grupo={detalleGrupoAbierto}
          isAdmin={!!detalleGrupoAbierto.soy_admin}
          onClose={() => setDetalleGrupoAbierto(null)}
          onBorrarGrupo={async (grupoId, confirmarNombre) => {
            await handleBorrarGrupo(grupoId, confirmarNombre);
            setDetalleGrupoAbierto(null);
          }}
          onSalirGrupo={async (grupoId) => {
            await handleSalirGrupo(grupoId);
            setDetalleGrupoAbierto(null);
          }}
          onGrupoRenombrado={(grupoId, nombreNuevo) => {
            handleGrupoRenombrado(grupoId, nombreNuevo);
            setDetalleGrupoAbierto(prev => prev && prev.id === grupoId ? { ...prev, nombre: nombreNuevo } : prev);
          }}
        />
      )}

      {showOnboarding && (
        <OnboardingModal onClose={() => {
          localStorage.setItem(`nanao_onboarding_done_${user.id}`, '1');
          setShowOnboarding(false);
        }} />
      )}
    </>
    </NotificationProvider>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <LoadingProvider>
        <AuthProvider>
          <BrowserRouter>
            <ErrorBoundary>
              <AppShell />
            </ErrorBoundary>
          </BrowserRouter>
        </AuthProvider>
      </LoadingProvider>
    </ThemeProvider>
  );
}
