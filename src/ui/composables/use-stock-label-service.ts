import { inject, type InjectionKey } from 'vue'
import type { StockLabelService } from '@/application/export/stock-label-service'

export const stockLabelServiceKey: InjectionKey<StockLabelService> = Symbol('stockLabelService')

export function useStockLabelService(): StockLabelService | undefined {
  return inject(stockLabelServiceKey, undefined)
}