// backend/scripts/restaurant-menu/menu.ts
// The Little Sicily menu of 03/12/2026 (from "Menu_3-12-2026.pdf"): three sections (Drinks, Food, Wines),
// the groups under each, every item with its price. `img` = the photo file in ./images (matched by eye to the product).
// Prices are in naira. Names are written exactly as on the client's menu (including their spellings).

export const ALLERGENS: Record<number, string> = { 1: "Gluten", 2: "Crustaceans", 3: "Eggs", 4: "Fish", 5: "Peanuts", 6: "Soy", 7: "Milk", 8: "Nuts", 9: "Celery", 10: "Mustard", 11: "Sesame", 12: "Sulphites", 13: "Lupins", 14: "Shellfish" };

export interface SeedItem { name: string; price: number; description: string; allergens: string[]; img?: number; stock?: { name: string; unit: string } }
export interface SeedGroup { name: string; nameIt: string; items: SeedItem[] }
export interface SeedSection { name: string; nameIt: string; groups: SeedGroup[] }

interface Opt { a?: number[]; img?: number; st?: string | false; sn?: string }
/** A normal item. `st` = the stock unit when it is a counted product (bottle, can…); leave it out for made-to-order dishes. */
const it = (name: string, price: number, description = "", o: Opt = {}): SeedItem => ({
  name, price, description, allergens: (o.a ?? []).map((n) => ALLERGENS[n]), ...(o.img !== undefined ? { img: o.img } : {}),
  ...(o.st ? { stock: { name: o.sn ?? name, unit: o.st } } : {}),
});
/** A counted drink: shown with its stock unit. */
const pc = (name: string, price: number, img?: number, a?: number[]) => it(name, price, "", { img, a, st: "pcs" });
const btl = (name: string, price: number, img?: number, a?: number[], d = "") => it(name, price, d, { img, a, st: "bottle" });
/** A spirit sold by the shot AND the bottle: two orderable lines, one stock row (the bottle). */
const spirit = (base: string, shot: number, bottle: number, img?: number): SeedItem[] => [
  it(`${base} (Shot)`, shot, "Price per shot", { img }),
  it(`${base} (Bottle)`, bottle, "Price per bottle", { img, st: "bottle", sn: base }),
];
const onlyBottle = (base: string, price: number, img?: number): SeedItem => it(base, price, "Only bottle", { img, st: "bottle" });
/** Not a product: a note shown in the menu (price 0 = cannot be ordered). */
const note = (name: string, text: string): SeedItem => it(name, 0, text);

const VAT = note("VAT And Service Charge", "All food & Drinks will be added of 7,5% VAT and 5% Service charge");

export const MENU: SeedSection[] = [
  {
    name: "Drinks", nameIt: "Bevande", groups: [
      { name: "Coffee & Tea", nameIt: "Caffè e Tè", items: [it("Single Espresso", 2000), it("American Coffee", 3000), it("Cappuccino", 3000), it("Hot Tea", 3000)] },
      { name: "Water And Mineral Water", nameIt: "Acqua e Acqua Minerale", items: [
        pc("Water (75 Cl) Table Water", 1000), pc("San Pellegrino Sparkling Mineral Water (75 Cl)", 4000, 54), pc("San Benedetto Sparkling Mineral Water (33 Cl) Can", 1500, 114),
        pc("Panna Still Mineral Water (25 Cl)", 2000, 83), pc("Panna Still Mineral Water (75 Cl)", 4000, 136), pc("San Benedetto Sparkling Mineral Water (33 Cl) Bottle", 2000, 81),
        pc("San Benedetto Sparkling Mineral Water (65 Cl) Bottle", 3500, 113), pc("San Benedetto Sparkling Mineral Water (50 Cl) Bottle", 3000),
      ] },
      { name: "Soft Drinks", nameIt: "Bibite", items: [
        pc("Schweppes Tonic Water (Local 33 Cl)", 2500, 32), pc("Schweppes Tonic Touch Orange Cl 20", 2500, 55), pc("Schweppes Tonic Touch Lime Cl 20", 2500, 5), pc("Schweppes Tonic Soda Water Cl 20", 2500, 20),
        pc("Schweppes Tonic Ginger Ale Cl 20", 2500, 18), pc("Schweppes Tonic Ginger & Chili Cl 20", 2500, 45), pc("San Pellegrino Chinotto Cl 33", 2500, 99),
        pc("Chantry Well Old Tonic (Imported 20 Cl)", 3500, 88), pc("Chantry Well Tonic Water Pinkpepper (Imported 20 Cl)", 3500, 89), pc("Chantry Well Tonic Water Ginger Beer (Imported 20Cl)", 3500, 13),
        pc("Coca Cola (60 Cl) PET", 1500, 77), pc("Fanta (60 Cl) PET", 1500, 76), pc("Sprite (60 Cl) PET", 1500, 75),
      ] },
      { name: "Beer", nameIt: "Birra", items: [
        pc("Heineken Beer Can 33 Cl", 2500, 74), pc("Budwaiser Beer Can 50 Cl", 2500, 73), pc("Beer Moretti Zero Alcool Free Bott. Cl 33 Imported", 3000, 102), pc("Beer Moretti The Red Cl 33 Imported", 4000, 6),
        pc("Beer Moretti Original Recipy Cl 33 Imported", 3500, 12), pc("Beer Peroni The Red Cl 33 Imported", 4000, 38), pc("Beer Corona Cl 33 Imported", 5500, 2), pc("Beer Heineken Alchool Free Cl 33 Imported", 3000, 1),
        pc("Beer Peroni Original Cl 33", 3500, 52), pc("Beer Stella Artois Cl 33 Imported", 4000, 9), pc("Beer Beck's Cl 33 Imported", 4000, 92), pc("Beer Ichnusa Cl 33 Imported", 3500, 103),
        pc("Beer Nastro Azzurro Cl 33 Imported", 3500, 34), pc("Beer Paulaner Cl 50 Imported", 6000, 11), pc("Beer Messina Original Recipy Cl 33 Imported", 3500, 25), pc("Beer Messina Crystal Salt Cl 50", 6000, 24),
      ] },
      { name: "Juices & Cocktail", nameIt: "Succhi", items: [
        it("Fresh Orange Juice Large", 4000), it("Mix Fresh Juice Large", 4000),
        pc("San Benedetto Juice Sugar Free Mix Fruit", 3500, 109), pc("San Benedetto Juice Sugar Free Pear, Banana, Pinapple", 3500, 30), pc("San Benedetto Juice Sugar Free Mango, Apple", 3500, 4),
        pc("San Benedetto Juice Sugar Free Red Fruit & Strawberry", 3500, 94), pc("San Benedetto Juice Sugar Free Orange, Lemon, Carrot", 3500, 22), pc("San Benedetto Juice Sugar Free Sicily Red Orange", 3500, 43),
        pc("Yoga Juice Orange Papaya Carrot & Turmeric Cl 680", 6500, 98), pc("Yoga Juice Red Berries Rhubarb & Chia Cl 680", 6500, 105), pc("Yoga Juice Apple & Banana Lt 1", 5000, 41), pc("Yoga Juice Peach Lt 1", 5000, 87),
        pc("Yoga Juice Pear Lt 1", 5000, 85), pc("Yoga Juice Apricot Lt 1", 5000, 29), pc("Yoga Juice Green Apple Lt 1", 5000, 28), pc("Yoga Juice Multivitamin Lt 1", 5000, 107),
        pc("Yoga Juice Pomegranade Lt 1", 5000, 84), pc("Yoga Juice Orange Carrot Lemon Lt 1", 5000, 39),
      ] },
      { name: "Mocktails", nameIt: "Mocktail", items: [
        it("Chapman (Large)", 6000, "Miranda, bitter lemon, grenadine."), it("Keep Sober", 8000, "Fresh lemon juice, grenadine, tonic water, sparkling water."),
        it("Little Siclily", 6000, "Fresh pineapple and watermelon juice, ginger, simple syrup.", { img: 79 }),
      ] },
      { name: "Cocktails", nameIt: "Cocktail", items: [
        it("Pina Colada", 8000, "White rum, Malibu, pineapple juice, coconut milk, fresh pineapple."), it("Margarita", 7000, "Tequila, Cointreau, Triple Sec, fresh lemon juice."),
        it("Long Island Ice Tea", 8000, "Vodka, white rum, gin, tequila, Triple Sec, fresh lemon juice, Coca Cola."), it("Skrewdriver", 7000, "Vodka, fresh orange juice."),
        it("Martini Cocktail", 7000, "Martini Bianco, Martini Dry, Martini Rosso."), it("Tequila Sunrise", 7000, "Tequila, orange juice, grenadine."), it("White Lady", 7000, "Gin, Cointreau, fresh lemon juice. Glass."),
        it("Mojito", 7000, "Rum, lime, brown sugar, mint leaves. Glass."), it("Manhattan", 7000, "Whiskey, Martini Rosso, Bitter Campari. Glass."), it("Sex On The Beach", 7000, "Vodka, Peach Schnapps, orange juice. Glass."),
        it("Moscow Mule", 8000, "Vodka, lime juice, Ginger Beer. Glass."), it("Frozen Daiquiri", 8000, "White rum, lime juice, simple syrup. Glass."),
      ] },
      { name: "Spirits", nameIt: "Distillati", items: [
        ...spirit("Gin Gordons", 2000, 25000, 86), ...spirit("Gin Bombay Saphire, Whitley Neill", 3000, 45000), ...spirit("Smirnoff Vodka", 2000, 35000), ...spirit("Malibu", 2000, 30000),
        ...spirit("Tequila (Jose Cuervo White) 1Litre", 2500, 40000), ...spirit("Tequila (Jose Cuerve Barrique) 1Litre", 4000, 50000), ...spirit("Tequila (1800 White)", 3000, 60000, 46),
        onlyBottle("Tequila (1800 Gold)", 80000), onlyBottle("Tequila (Patron White)", 60000), onlyBottle("Tequila (Patron Reserve)", 80000, 97), onlyBottle("Tequila (Kah)", 80000, 91), onlyBottle("Gray Goose Vodka", 100000, 42),
        ...spirit("Baileys", 2500, 40000), ...spirit("Bacardi Rum", 2000, 35000), ...spirit("Jagermeister", 2000, 45000), ...spirit("Martini", 2000, 30000, 35),
        ...spirit("Grappa Nardini, Grappa Candolini (Barrique)", 4000, 60000), ...spirit("Grappa Candolini", 3000, 50000), ...spirit("Sambuca, Limoncello, Amaretto Di Saronno", 2500, 45000), ...spirit("Bitter Campari", 2500, 40000),
        onlyBottle("Ron Zacapa 23 Y.O Centenario Soleira", 180000, 47), onlyBottle("Ron Pampero Anejo Especial", 80000, 133), ...spirit("Jack Daniels Burbon", 4000, 60000, 33), ...spirit("Amaro Montenegro", 2000, 35000),
        it("Gin Hendrix cl 70", 75000, "Only bottle", { st: "bottle" }), it("Gin mare cl 70", 65000, "Only bottle", { st: "bottle" }),
      ] },
      { name: "Scotch Whisky", nameIt: "Whisky Scozzese", items: [
        ...spirit("Johnnie Walker Red", 2000, 35000), ...spirit("Johnnie Walker Black", 4000, 60000, 134), ...spirit("Glenfiddich 12 Years", 6000, 120000),
        onlyBottle("Glenfiddich 15 Years", 220000, 108), onlyBottle("Glenfiddich 18 Years", 320000, 15), onlyBottle("Macallan 12 Years", 200000, 51), onlyBottle("Macallan 15 Years", 350000, 37),
        onlyBottle("Glenmorange 18 Years", 300000, 21), onlyBottle("Cardhu Whisky", 100000, 7),
      ] },
      { name: "Irish Whiskey", nameIt: "Whiskey Irlandese", items: [
        ...spirit("Jameson Irish Whiskey", 4000, 60000, 53), onlyBottle("Jameson Irish Whiskey Black Barrel", 85000, 106), onlyBottle("Telling Irish Whiskey", 100000, 110), onlyBottle("Hide 1922 Irish Whiskey", 65000, 31),
      ] },
      { name: "Cognac", nameIt: "Cognac", items: [onlyBottle("Remy Martin VSOP", 160000, 23), onlyBottle("Hennessy VSOP", 200000, 82), onlyBottle("Hennessy VS", 100000, 40), onlyBottle("Martell Blue Swift", 100000, 27)] },
      { name: "Informations", nameIt: "Informazioni", items: [VAT] },
    ],
  },
  {
    name: "Food", nameIt: "Cibo", groups: [
      { name: "Breakfast", nameIt: "Colazione", items: [
        it("English Breakfast", 14000, "3 eggs, sliced bacon, grilled vegetables, mushrooms, baked beans, chicken sausage, 3 slices of homemade bread.", { a: [1, 3] }),
        ...["Croissant Choccolate", "Croissant Chantilly Cream", "Plain Croissant", "Croissant Cherry Jam", "Choccolate Roll", "Lemon Pastry Cake", "Croissant Five Cereal"].map((n) => it(n, 3000, "", { a: [1, 3, 7] })),
      ] },
      { name: "Pizzas", nameIt: "Pizze", items: [
        it("Focaccia", 7000, "Pizza dough, rosemary, extra virgin olive oil, ground salt, black pepper.", { a: [1], img: 61 }),
        it("Margherita", 13000, "Tomato sauce, mozzarella, extra virgin olive oil, oregano.", { a: [1, 7] }),
        it("Pizza Salame", 16000, "Tomato sauce, mozzarella, Milano salami, extra virgin olive oil, oregano.", { a: [1, 7] }),
        it("Pizza Spicy Salami", 16000, "Tomato sauce, mozzarella, Napoli spicy salami, extra virgin olive oil, oregano.", { a: [1, 7] }),
        it("Pizza Pepperoni", 16000, "Tomato sauce, mozzarella, pepperoni salami, extra virgin olive oil, oregano.", { a: [1, 7] }),
        it("Pizza Americana", 17000, "Tomato sauce, mozzarella, pork sausages, french fries, extra virgin olive oil, oregano.", { a: [1, 7] }),
        it("Pizza Capricciosa", 17000, "Tomato sauce, mozzarella, cooked ham, mushrooms, egg, extra virgin olive oil, oregano.", { a: [1, 3, 7] }),
        it("Pizza Caprese", 17000, "Fresh tomato cubes, buffalo mozzarella, fresh basil, extra virgin olive oil. All ingredients are raw.", { a: [1, 7] }),
        it("Pizza Napoli", 15000, "Tomato sauce, anchovies, capers, black olives, extra virgin olive oil, oregano.", { a: [1, 4, 7], img: 101 }),
        it("Pizza Cooked Ham", 16000, "Tomato sauce, mozzarella, cooked ham, extra virgin olive oil, oregano.", { a: [1, 7] }),
        it("Pizza Parma", 19000, "Tomato sauce, mozzarella, raw Parma ham, extra virgin olive oil, oregano.", { a: [1, 7] }),
        it("Pizza Four Cheese", 16000, "Mozzarella, blue cheese, cheddar cheese, pecorino, parmesan.", { a: [1, 7] }),
        it("Pizza Vegetarian", 16000, "Tomato sauce, mozzarella, onions, mushrooms, grilled zucchini, grilled eggplant, vegetables, extra virgin olive oil, oregano.", { a: [1, 7] }),
        it("Pizza Porcini", 21000, "Tomato sauce, mozzarella, porcini mushrooms, arugula leaves, parmesan flakes, extra virgin olive oil, oregano.", { a: [1, 7] }),
        it("Pizza Truffle", 26000, "Mozzarella, porcini truffle cream, sliced and powdered truffle, extra virgin olive oil, rosemary.", { a: [1, 7] }),
        it("Pizza Smooked Salmon", 24000, "Mozzarella, avocado, guacamole sauce, smoked salmon, arugula leaves, almond granules.", { a: [1, 4, 7, 8] }),
        it("Pizza Tuna & Onions", 17000, "Tomato sauce, mozzarella, tuna, onions, extra virgin olive oil, oregano.", { a: [1, 4, 7] }),
        it("Chicken Pizza", 18000, "Tomato sauce, mozzarella, green peppers, onions, fresh tomato, chicken.", { a: [1, 7] }),
        it("Pizza Diablo", 17000, "Tomato sauce, mozzarella, spicy pepperoni salami, green and red peppers, onions.", { a: [1, 7] }),
      ] },
      { name: "Appetizers", nameIt: "Antipasti", items: [
        it("Italian Apetizer", 24000, "Selection of ham/salami, assorted cheeses, and focaccia.", { a: [1, 7], img: 66 }),
        it("Bruschetta Porcini & Truffle", 13000, "4 slices of bread with porcini mushroom and truffle cream.", { a: [1], img: 70 }),
        it("Corn Flake Chicken Strips", 10000, "Chicken julienne, breadcrumbs, cornflakes.", { a: [1], img: 67 }),
        it("Caprese Salad Plate", 14000, "Mozzarella, fresh tomatoes, extra virgin olive oil, basil, oregano.", { a: [7], img: 62 }),
        it("Smooked Salmon Bruschetta", 15000, "4 slices of bread, guacamole sauce, avocado, smoked salmon.", { a: [1, 4], img: 65 }),
        it("Bruschetta", 7000, "6 slices of bread, fresh tomato cubes, garlic, extra virgin olive oil, oregano.", { a: [1], img: 69 }),
        it("Baffalo Chicken Wings", 10000, "6 chicken wings, aurora sauce, BBQ sauce, sesame seeds.", { a: [11] }),
        it("Beef Carpaccio", 16000, "Thinly sliced raw beef, extra virgin olive oil, arugula, parmesan.", { a: [7] }),
        it("Beef Wagyu Tartare", 21000, "Chopped raw Wagyu fillet, arugula, extra virgin olive oil, parmesan flakes.", { a: [7] }),
      ] },
      { name: "Toasts & Burger", nameIt: "Toast e Burger", items: [
        it("Polignano a mare", 14000, "Fresh burrata cheese in a bed of fresh rocket leaf with extra virgin oil salt pepper"),
        it("Italian Toast", 8000, "Sliced bread, butter, sliced cooked ham, edamer cheese.", { a: [1, 7] }),
        it("Caprese Toast", 8000, "Sliced bread, fresh tomatoes, mozzarella, extra virgin olive oil, oregano.", { a: [1, 7] }),
        it("Club Sandwich", 12000, "Sliced bread, edamer cheese, lettuce, eggs, cooked ham, bacon, fresh tomatoes.", { a: [1, 3, 7] }),
        it("Truffle Burger Dream", 18000, "Edamer cheese, lettuce, 150g juicy beef, mushrooms, bacon, fresh tomatoes, truffle sauce.", { a: [1, 7] }),
      ] },
      { name: "Pasta", nameIt: "Pasta", items: [
        it("Fresh gnocchi pasta with mussels,chick peas & truffle", 25000, "Fresh pasta gnocchi of potato with mussels chick peas& truffle", { img: 56 }),
        it("Pasta Spaghetti Quadri", 21000, "With tuna bottarga.", { a: [1, 4] }),
        it("Lasagne Italian Recipe", 17000, "45 minutes.", { a: [1, 3, 7], img: 57 }),
        it("Risotto With Porcini", 22000, "With porcini mushroom and truffle cream.", { a: [7], img: 68 }),
        it("Pasta farfalle with pesto sauce and chicken", 17000, "With pesto sauce, chicken and Parmesan cheese", { a: [1, 7, 8] }),
        it("Home made pasta fettucce with bolognese sauce", 15000, "bolognese sauce (beef meat used )", { a: [1, 9] }),
        it("Pasta Calamarata Alla Carbonara", 18000, "With bacon and eggs.", { a: [1, 3, 7] }),
        it("Pasta Spaghettoni sea food", 25000, "With mussels, clams, sea urchin.", { a: [1, 14], img: 17 }),
        it("Cannelloni Vegetarians", 16000, "Home made pasta with spinach, burrata cheese, besciamelle sauce, salt and pepper", { img: 58 }),
      ] },
      { name: "Main Courses", nameIt: "Secondi", items: [
        it("Octopus Luciana style", 28000, "Octopus fish with onions tomato sauce , chilly pepper, extra virgin oil salt pepper oregano ,rosemary , parsley", { img: 71 }),
        it("Beef Tenderloin Steak BBQ", 42000, "300/350 gr. with french fries or fresh season salad", { img: 63 }),
        it("T- Bone Steak BBQ", 50000, "500/600 gr. with french fries or fresh season salad"),
        it("Beef Rib-Eye BBQ", 40000, "250/300 gr. with french fries or fresh season salad"),
        it("Chicken Schnitzel", 22000, "with french fries or fresh season salad", { a: [1, 3], img: 60 }),
        it("Beef Picanha BBQ", 40000, "300/350 gr. Con patatine fritte o insalata fresca."),
        it("Lamb Rack French Trim ( 2 persons)", 100000, "7/8 fingers 700/800 gr. new Zeeland.", { img: 59 }),
        it("Lamb Rack French Trim", 45000, "3 finger 300/350 gr. New Zeeland."),
        it("Beef Tomahawk BBQ", 80000, "900/1100 gr. with french fries or fresh season salad"),
        it("Roasted Pork Shank", 30000, "600g, with mushroom sauce on a bed of mashed potatoes", { img: 100 }),
      ] },
      { name: "Salads & Side Plate", nameIt: "Insalate e Contorni", items: [
        it("Chicken Salad", 14000, "Grilled chicken, green salad, boiled potatoes, black olives, sweet corn, tomatoes."),
        it("Saute Of Vegetables", 3500, "Broccoli, cauliflower, carrots, green beans."),
        it("Coleslow", 3000, "Green pepper, carrot, cabbage, mayonnaise.", { a: [3] }),
        it("Fresh Season Salad", 3000, "Tomatoes, lettuce, cucumber, carrot, cabbage."),
        it("Tuna Salad", 13000, "Tuna in olive oil, sweet corn, boiled potatoes, hard-boiled eggs, spring onions, tomatoes.", { a: [3, 4], img: 44 }),
        it("Chips", 2500, "French fries."),
      ] },
    ],
  },
  {
    name: "Wines", nameIt: "Vini", groups: [
      { name: "Wines Red", nameIt: "Vini Rossi", items: [
        btl("Massucco barbera d’alba red wine 2021", 42000, 104, undefined, "Barbera d’alba red wine from Piemonte"), btl("Brunello di Montalcino red wine", 100000, 111, undefined, "Brunello di montalcino red wine from Abruzzo 2018"),
        btl("Terre migliori red wine 2017", 80000, 120, undefined, "Red wine from Abruzzo 2017"), btl("MASSUCCO", 42000, 119, undefined, "Nebbiolo d’alba"), btl("Alberto ballarin", 40000, undefined, undefined, "Dolcetto d’alba"),
        btl("CORMONS” collio merlot”", 45000, 131), btl("Red Wine Massucco Barbera D'alba", 42000, 104, [12]), btl("Red Wine Dolcetto Asti Monteverdi", 27000, 36, [12]), btl("PLANETA “Plumbago “", 40000, 132),
        btl("Red Wine San Zenone Colle Palestini Molise Cabernet Sauvignon", 25000, 121, [12]), btl("Red Wine San Zenone Il Viandante", 35000, 122, [12]), btl("Red Wine Sabbie Dell'Etna Firriato", 50000, 49, [12]),
      ] },
      { name: "Wines White", nameIt: "Vini Bianchi", items: [
        btl("CORMONS “traminer”", 45000, 123), btl("White Wine Astoria Chardonnay Estro", 26000, 16, [12]), btl("White Wine Pinot Grigio Alisia", 26000, 26, [12]),
        btl("White Wine Sauvignon Blanc Suade", 26000, 0, [12]), btl("White Wine Grillo Sicilia DOC Bio", 26000, 3, [12]),
      ] },
      { name: "Low Alcohol Flavored Wine", nameIt: "Vini Aromatizzati a Bassa Gradazione", items: [
        btl("FIORELLO “ fragolino “", 15000, 126), btl("Stella rosa “ green apple”", 25000, 128), btl("Stella rosa “watermelon”", 25000, 130), btl("Stella rosa “Moscato “", 20000, 129),
        btl("Stella Rosa Green Apple", 20000, 50, [12], "75 cl 5% Alchool."), btl("Stella Rosa Strawberry Rose", 25000, 8, [12], "75 cl 5% Alchool."),
        it("Stella Rosa Tropical Mango", 4000, "33 cl 5% alchool.", { a: [12], img: 115, st: "pcs" }),
      ] },
      { name: "Sparkling Bollicine", nameIt: "Bollicine", items: [
        btl("Astoria Sparkling Wine Sushi", 25000, 90, [12]), btl("Foss Marrai Strada Di Guia 109", 30000, 14, [12]), btl("Berlucchi Cuvee Imperal Franciacorta", 60000, 96, [12]),
        btl("Foss Marrai Club Dei Saggi", 40000, 19, [12]), btl("Stella Rosa Gold Edition", 35000, 48, [12]),
      ] },
      { name: "Informations", nameIt: "Informazioni", items: [VAT] },
    ],
  },
];

export const TABLE_COUNT = 9;
