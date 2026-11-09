import {createDaybookAutoWorker} from './daybook-auto';
import {ashCatalog,ashCatalogEnabled} from './ash-catalog';
export function createAshCatalogWorker(dependencies:Parameters<typeof createDaybookAutoWorker>[0]={}){
 return createDaybookAutoWorker({enabled:ashCatalogEnabled,tick:()=>ashCatalog.tick(),...dependencies});
}
const registry=globalThis as typeof globalThis&{__ashCatalogWorker?:ReturnType<typeof createAshCatalogWorker>};
export function startAshCatalog(){
 if(!ashCatalogEnabled()||registry.__ashCatalogWorker)return;
 const worker=createAshCatalogWorker();registry.__ashCatalogWorker=worker;process.once('exit',()=>worker.stop());worker.start();
}
