import React, { useState, Suspense, lazy } from 'react';
import { TradingProvider, useTrading } from './context/TradingContext';
import { Header } from './components/common/Header';
import { TabBar, TabType } from './components/common/TabBar';
import { PortfolioView } from './views/PortfolioView';
import { MarketsView } from './views/MarketsView';

// 4. Code Splitting & Dynamic Imports with React.lazy
const StockDetailView = lazy(() => import('./views/StockDetailView').then((m) => ({ default: m.StockDetailView })));
const HistoryView = lazy(() => import('./views/HistoryView').then((m) => ({ default: m.HistoryView })));
const RankingView = lazy(() => import('./views/RankingView').then((m) => ({ default: m.RankingView })));
const SettingsView = lazy(() => import('./views/SettingsView').then((m) => ({ default: m.SettingsView })));
const GamesLobbyView = lazy(() => import('./views/GamesLobbyView').then((m) => ({ default: m.GamesLobbyView })));
const SearchModal = lazy(() => import('./components/common/SearchModal').then((m) => ({ default: m.SearchModal })));

function ViewFallback() {
  return (
    <div className="flex-1 min-h-[300px] flex items-center justify-center p-8">
      <div className="w-6 h-6 rounded-full border-2 border-ios-blue border-t-transparent animate-spin" />
    </div>
  );
}

function AppContent() {
  const { positions, isLobbyOpen, notice, dismissNotice, syncStatus } = useTrading();
  const [activeTab, setActiveTab] = useState<TabType>('portfolio');
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null);
  const [isSearchOpen, setIsSearchOpen] = useState<boolean>(false);
  const [isHoursOpen, setIsHoursOpen] = useState<boolean>(false);

  const handleSelectSymbol = (symbol: string) => {
    setSelectedSymbol(symbol);
  };

  const getHeaderTitle = () => {
    if (selectedSymbol) return selectedSymbol;
    switch (activeTab) {
      case 'portfolio':
        return 'Portafolio';
      case 'markets':
        return 'Mercados';
      case 'history':
        return 'Historial';
      case 'ranking':
        return 'Ranking';
      case 'settings':
        return 'Ajustes';
      default:
        return 'Stock Game';
    }
  };

  return (
    <div className="min-h-screen bg-ios-bg-light dark:bg-ios-bg-dark text-zinc-900 dark:text-zinc-100 flex flex-col transition-colors duration-200 selection:bg-ios-blue selection:text-white">
      {/* iOS Top Bar */}
      {!selectedSymbol && (
        <Header
          title={getHeaderTitle()}
          onOpenSearch={() => setIsSearchOpen(true)}
        />
      )}

      {/* Avisos de sincronización */}
      {(notice || syncStatus === 'offline') && (
        <div className="w-full max-w-md mx-auto px-4 pt-2" role="status">
          <div className="p-3 rounded-2xl bg-ios-orange/15 border border-ios-orange/30 text-xs font-medium text-zinc-900 dark:text-zinc-50 flex items-start justify-between gap-2">
            <span>{notice ?? 'Sin conexión: ves los últimos datos guardados. Tus cambios se subirán cuando vuelva.'}</span>
            {notice && (
              <button type="button" onClick={dismissNotice} className="font-bold text-ios-orange shrink-0 ios-active">
                Entendido
              </button>
            )}
          </div>
        </div>
      )}

      {/* Main Screen Content */}
      <main className="flex-1 w-full max-w-md mx-auto">
        <Suspense fallback={<ViewFallback />}>
          {selectedSymbol ? (
            <StockDetailView
              symbol={selectedSymbol}
              onBack={() => setSelectedSymbol(null)}
            />
          ) : (
            <>
              {activeTab === 'portfolio' && (
                <PortfolioView
                  onSelectSymbol={handleSelectSymbol}
                  onExploreMarkets={() => setActiveTab('markets')}
                  onOpenOrders={() => {
                    setActiveTab('markets');
                    setIsHoursOpen(true);
                  }}
                />
              )}

              {activeTab === 'markets' && (
                <MarketsView
                  onSelectSymbol={handleSelectSymbol}
                  onOpenSearch={() => setIsSearchOpen(true)}
                  hoursOpen={isHoursOpen}
                  onHoursOpenChange={setIsHoursOpen}
                />
              )}

              {activeTab === 'history' && <HistoryView />}

              {activeTab === 'ranking' && <RankingView />}

              {activeTab === 'settings' && <SettingsView />}
            </>
          )}
        </Suspense>
      </main>

      {/* iOS Bottom Navigation Bar - only shown when not on a specific stock detail page */}
      {!selectedSymbol && (
        <TabBar
          activeTab={activeTab}
          onChangeTab={(tab) => {
            setSelectedSymbol(null);
            setIsHoursOpen(false);
            setActiveTab(tab);
          }}
          openPositionsCount={positions.length}
        />
      )}

      {/* Global Stock Search Modal & Games Lobby */}
      <Suspense fallback={null}>
        {isSearchOpen && (
          <SearchModal
            isOpen={isSearchOpen}
            onClose={() => setIsSearchOpen(false)}
            onSelectSymbol={(sym) => {
              setSelectedSymbol(sym);
              setIsSearchOpen(false);
            }}
          />
        )}

        {isLobbyOpen && <GamesLobbyView />}
      </Suspense>
    </div>
  );
}

export default function App() {
  return (
    <TradingProvider>
      <AppContent />
    </TradingProvider>
  );
}
