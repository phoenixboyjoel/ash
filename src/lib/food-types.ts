export type FoodVerdict = 'yes' | 'maybe' | 'no' | 'unsure';
export type FoodChannel = 'restaurant' | 'doordash';
export interface FoodDish {
  name: string;
  orderAgain: FoodVerdict;
  notes: string;
}
export interface FoodVisitInput {
  channel: FoodChannel;
  restaurant: string;
  location: string;
  cuisine: string;
  status: 'visited' | 'want-to-try';
  visitedOn: string | null;
  rating: number | null;
  wouldReturn: FoodVerdict;
  dishes: FoodDish[];
  notes: string;
  archived: boolean;
}
export interface FoodVisit extends FoodVisitInput {
  id: string;
  createdAt: string;
  updatedAt: string;
}
export type FoodFilter = 'all' | 'favorites' | 'want-to-try' | 'archived';

export function filterFoodVisits(visits: FoodVisit[], filter: FoodFilter, search: string, channel?: FoodChannel): FoodVisit[] {
  const normalize = (text:string) => text.normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  const words = normalize(search).trim().split(/\s+/).filter(Boolean);
  return visits.filter(visit => {
    if (channel && visit.channel !== channel) return false;
    if (visit.archived !== (filter === 'archived')) return false;
    if (filter === 'favorites' && (visit.status !== 'visited' || visit.wouldReturn === 'no' || !(visit.wouldReturn === 'yes' || (visit.rating ?? 0) >= 4 || visit.dishes.some(dish => dish.orderAgain === 'yes')))) return false;
    if (filter === 'want-to-try' && visit.status !== 'want-to-try') return false;
    const haystack = normalize([visit.restaurant, visit.location, visit.cuisine, visit.notes, ...visit.dishes.flatMap(dish => [dish.name,dish.notes])].join(' '));
    return words.every(word => haystack.includes(word));
  }).sort((a,b) => {
    if (filter === 'favorites') {
      const rating = (b.rating ?? 0) - (a.rating ?? 0);
      if (rating) return rating;
    }
    return (b.visitedOn || b.createdAt.slice(0,10)).localeCompare(a.visitedOn || a.createdAt.slice(0,10)) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
  });
}

export function foodInput(visit: FoodVisit): FoodVisitInput {
  const {id,createdAt,updatedAt,...input} = visit;
  void id; void createdAt; void updatedAt;
  return input;
}
