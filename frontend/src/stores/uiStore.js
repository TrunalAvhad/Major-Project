import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

/**
 * Navigation and global modals. The active screen survives a page reload
 * (sessionStorage: per tab, cleared when the tab closes).
 */
export const useUiStore = create(persist(
  (set) => ({
    activeScreen: 'home',
    activeModal: null,          // 'haltTraining' | 'quarantine' | 'exportWeights' | null
    activeMockState: 'normal',  // StatesDemoView preview: 'normal' | 'loading' | 'empty' | 'error'
    mobileMenuOpen: false,

    setActiveScreen: (activeScreen) => set({ activeScreen, mobileMenuOpen: false }),
    setActiveModal: (activeModal) => set({ activeModal }),
    setActiveMockState: (activeMockState) => set({ activeMockState }),
    setMobileMenuOpen: (mobileMenuOpen) => set({ mobileMenuOpen }),
  }),
  {
    name: 'medfl_ui',
    storage: createJSONStorage(() => sessionStorage),
    partialize: (s) => ({ activeScreen: s.activeScreen }),
  },
));
