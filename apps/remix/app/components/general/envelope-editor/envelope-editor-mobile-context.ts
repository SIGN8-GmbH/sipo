import { createContext, useContext } from 'react';

export const MobileSidebarContext = createContext<() => void>(() => {});

export const useMobileSidebar = () => useContext(MobileSidebarContext);
