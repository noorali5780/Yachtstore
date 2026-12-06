import zipfile, xml.etree.ElementTree as ET, json, re

def to_slug(name):
    return re.sub(r'[^a-zA-Z0-9]+', '-', name).strip('-').lower()

def get_editorial_narrative(name, cat, base_b, max_b, day_r, over_r, notes, spec):
    # Determine builder brand and model line
    brand = name.split()[0]
    
    # Paragraph 1: Builder heritage & design
    if "Axopar" in name:
        p1 = f"The {name} exemplifies Finnish adventure boating at its finest. Built on a twin-stepped 20-degree deep-V hull, it delivers unmatched sea-keeping, remarkable fuel efficiency, and a smooth, dry ride through the choppy inlets of South Florida. Its low center of gravity and walk-around deck architecture make it an exhilarating vessel for island-hopping across Biscayne Bay or cruising the historic New River."
        p2 = f"Deck and cabin accommodations are designed for high-utility coastal escapes. {notes} The helm station features modern glass-bridge navigation, ergonomic sport seating, and sun protection, while the foredeck and aft cockpits convert effortlessly between dining lounges and open sunbeds."
        p3 = f"Ideal for day charters departing from Miami, Fort Lauderdale, or West Palm Beach. With an estimated day rate of ${day_r:,}/day (8-hour hire) and standard 3-day minimum booking, it is a premier choice for active sandbar excursions, coastal cruising, and waterfront restaurant arrivals."
        features = ["Twin-Stepped Deep-V Hull", "Walk-Around Deck Architecture", "Ergonomic Glass Bridge Helm", "Foredeck Sunbed & Social Lounge", "Convertible Cockpit Seating", "Shallow 2.8ft Draft for Sandbars"]
    elif "Azimut" in name:
        if "Magellano" in name:
            p1 = f"The {name} represents Azimut's celebrated long-range explorer philosophy, designed by Cor D. Rover and Pierluigi Ausonio. Featuring a Dual Mode semi-displacement hull, it glides with whisper-quiet elegance at displacement speeds while retaining the power for spirited coastal passages across the Gulf Stream and Florida Keys."
            p2 = f"Inside, warm Italian woods, panoramic vertical salon windows, and bespoke Italian furnishings create a sanctuary of understated elegance. {notes} Guests enjoy an expansive flybridge with wet bar, shaded aft dining terrace, and a tranquil bow lounge designed for sunset cocktails."
            p3 = f"For extended South Florida charters, the {name} offers extraordinary luxury. With rates estimated at ${day_r:,}/day or ${over_r:,}/night (with nights aboard) under our 3-day minimum standard, it provides the ultimate platform for private multi-day itineraries from Biscayne Bay to the Palm Beaches."
            features = ["Dual Mode Semi-Displacement Hull", "Expansive Explorer Flybridge", "Full-Beam Owner's Suite", "Panoramic Main Deck Salon", "Seakeeper Gyro Stabilization", "Hydraulic Tender & Swim Platform"]
        elif "Seadeck" in name:
            p1 = f"The {name} is the vanguard of Azimut's low-emission hybrid luxury series. Engineered with extensive carbon fiber and eco-sustainable interior materials, it introduces the revolutionary 'Fun Island' aft terrace, where drop-down bulwarks transform the cockpit into a massive seaside beach club level with the turquoise waters."
            p2 = f"The interior reflects contemporary Italian minimalism, bathed in natural light through 360-degree salon glazing. {notes} Every detail—from recycled teak decks to acoustic insulation—is calibrated for serene coastal relaxation without compromising performance."
            p3 = f"Chartering the {name} in Miami or Fort Lauderdale delivers an avant-garde yachting lifestyle. Day hire is estimated at ${day_r:,}/day, with overnight continuous hire at ${over_r:,}/night (3-day minimum), offering an eco-conscious luxury escape along the South Florida coast."
            features = ["'Fun Island' Expanding Beach Club", "Carbon-Tech Superstructure", "Volvo Penta IPS Pod Drives", "360-Degree Panoramic Glazing", "Eco-Conscious Italian Joinery", "Drop-Down Cockpit Terraces"]
        elif "Fly" in name:
            p1 = f"The {name} is a triumph of Italian flybridge naval architecture by Alberto Mancini and Azimut Yachts. Combining dynamic exterior lines with a carbon-fiber superstructure, it delivers athletic cruising speeds alongside lavish multi-level living spaces designed specifically for sunny South Florida waters."
            p2 = f"Its crowned flybridge provides an open-air penthouse experience with a dedicated wet bar, alfresco dining table, and forward sunpads. {notes} The main deck salon features seamless floor-to-ceiling glass, connecting directly with the shaded aft cockpit and hydraulic swim platform."
            p3 = f"Charter itineraries aboard the {name} excel across Biscayne Bay celebrations and coastal passages to Fort Lauderdale. Planning rates start from ${day_r:,}/day for daytime cruising and ${over_r:,}/night for overnight stays (3-day minimum standard), supported by professional captain and crew."
            features = ["Expansive Open-Air Flybridge", "Full-Beam Master Stateroom", "Carbon Fiber Superstructure", "Hydraulic Bathing Platform", "Miele Gourmet Galley", "Raymarine Axiom Glass Bridge"]
        else: # S Series
            p1 = f"The {name} embodies the aggressive elegance of Azimut's high-performance sport yacht fleet. Powered by state-of-the-art triple or twin Volvo Penta IPS propulsion, its carbon-fiber hull cuts through offshore waves with breathtaking agility, reaching speeds exceeding 30 knots in absolute tranquility."
            p2 = f"The aerodynamic profile conceals vast, light-filled staterooms crafted by world-class Italian interior designers. {notes} An expansive sport flybridge, bow lounge with retractable bimini, and tender garage that opens into a private waterfront terrace ensure sublime entertaining at anchor."
            p3 = f"Whether hosting VIP sunset gatherings along Las Olas or embarking on a high-speed coastal cruise to Palm Beach, the {name} sets the standard for South Florida luxury. Day hire is estimated at ${day_r:,}/day and continuous overnight hire at ${over_r:,}/night (minimum 3 calendar days)."
            features = ["Triple Volvo IPS Propulsion", "Carbon Fiber Hull & Deck", "Sportfly Sun Lounge", "Tender Garage & Beach Platform", "Electro-Hydraulic Sunroof", "B&O Premium Marine Audio"]
    elif "Princess" in name:
        p1 = f"The {name} is handcrafted in Plymouth, England, representing the pinnacle of British luxury boatbuilding. Renowned for its resin-infused deep-V hull, it delivers exceptional sea-keeping, high-speed stability, and an impeccably quiet ride whether navigating the Intracoastal Waterway or offshore Gulf Stream swells."
        p2 = f"Accommodations showcase the finest satin timber, hand-stitched leather, and bespoke architectural fixtures. {notes} The yacht boasts a palatial main-deck salon, gourmet galley, and private staterooms with dedicated en-suite bathrooms, alongside vast exterior sunbeds on both the bow and aft deck."
        p3 = f"Chartering the {name} provides an elite private experience for celebrations, milestone birthdays, and family getaways across South Florida. Available from ${day_r:,}/day or ${over_r:,}/night for overnight charters (3-day minimum), it guarantees refined comfort and impeccable service."
        features = ["Resin-Infused Deep-V Hull", "Handcrafted Satin Joinery", "Full-Beam Stateroom with En-Suite", "Hydraulic High-Low Swim Platform", "Dual Helm Stations", "Tropical Climate Air Conditioning"]
    elif "Sunseeker" in name:
        p1 = f"The {name} carries Sunseeker's iconic Poole heritage, blending race-bred naval architecture with superyacht levels of luxury. Its aggressive profile, sweeping coachroof, and razor-sharp entry deliver thrilling acceleration and effortless high-speed cruising between Miami, Fort Lauderdale, and the Palm Beaches."
        p2 = f"Inside, contemporary British styling pairs dark lacquer accents with rich fabrics and panoramic hull glazing. {notes} The social layout is optimized for alfresco entertaining, featuring an expansive aft cockpit with wet bar, hydraulic bathing platform for water sports, and foredeck sunbeds."
        p3 = f"The {name} is tailored for clients seeking both exhilarating coastal performance and five-star relaxation. Estimated at ${day_r:,}/day for daytime charters and ${over_r:,}/night for overnight stays (3-day minimum charter standard), it turns heads in every marina from Coconut Grove to Palm Beach."
        features = ["High-Performance Deep-V Hull", "Hydraulic Submersible Platform", "Panoramic Hull-Side Windows", "Wet Bar with Electric Grill", "Sonos Multi-Zone Sound System", "Foredeck Portuguese Bridge Lounge"]
    elif "Lagoon" in name or "Leopard" in name:
        is_power = "Powercat" in name or "SIXTY 7" in name
        craft_type = "power catamaran" if is_power else "luxury sailing catamaran"
        p1 = f"The {name} is a premier {craft_type} designed by leading naval architects to maximize stability, deck area, and shallow-water access throughout South Florida and the Bahamas. Its dual-hull beam provides more than double the social living space of traditional monohulls."
        p2 = f"The continuous single-level salon flows seamlessly into the shaded aft cockpit and forward terrace. {notes} With its shallow draft, the yacht safely anchors in shallow, crystal-clear sandbars like Nixon Beach and Lake Worth Lagoon where deep-draft vessels cannot follow."
        p3 = f"Renowned for family charters, multi-day celebrations, and serene coastal living, the {name} offers unparalleled space and comfort. Available from ${day_r:,}/day (day hire) and ${over_r:,}/night (overnight hire) with our standard 3-day minimum booking policy."
        features = ["Extra-Wide Dual Hull Stability", "Shallow Draft Sandbar Capability", "Expansive Flybridge Lounge", "Hydraulic Tender Lift & Swim Deck", "Forward Cockpit Lounge", "Gourmet Chef's Island Galley"]
    elif "Beneteau" in name:
        if "Trawler" in name:
            p1 = f"The {name} represents Beneteau's celebrated passage-making trawler lineage. Engineered for long-range efficiency, coastal independence, and blue-water comfort, its semi-displacement hull provides safe, exceptionally quiet navigation along the Intracoastal Waterway and Florida coastal passes."
            p2 = f"The interior layout emphasizes home-like practicality and panoramic 360-degree ocean views. {notes} Wide, sheltered side decks ensure safe transit for guests of all ages, while the vast flybridge provides shaded dining and sunbathing under Florida skies."
            p3 = f"The {name} is the ideal platform for family voyages, holiday getaways, and relaxed multi-day journeys. Offered at planning rates from ${day_r:,}/day or ${over_r:,}/night (3-day minimum duration), it offers dependable luxury and generous stateroom comfort."
            features = ["Long-Range Semi-Displacement Hull", "Asymmetrical Sheltered Side Decks", "360-Degree Panoramic Wheelhouse", "Vast Flybridge with Wet Bar", "Low Fuel Consumption Cruising", "Convertible Salon Dining"]
        elif "First" in name or "Oceanis" in name:
            p1 = f"The {name} is a world-class sailing cruiser from Beneteau's legendary yards. Designed in collaboration with naval architects like Marc Lombard and Roberto Biscontini, it combines spirited windward performance with the serene luxury of monohull sailing under South Florida breezes."
            p2 = f"The deck layout is clean and uncluttered, with twin helm stations, flush deck hatches, and a drop-down electric transom swim platform. {notes} Below deck, light oak woodwork and ambient LED lighting create a welcoming coastal sanctuary."
            p3 = f"Perfect for sailing enthusiasts and eco-conscious ocean travelers. Planning estimates start at ${day_r:,}/day or ${over_r:,}/night (3-day minimum standard), allowing guests to experience authentic trade-wind sailing through Biscayne Bay and the Florida Keys."
            features = ["Performance Cruiser Hull Design", "Twin Composite Steering Wheels", "Electric Drop-Down Swim Platform", "Flush Teak Cockpit & Sunbeds", "Spacious Staterooms in Light Oak", "Fully Equipped Sea-Going Galley"]
        else: # Gran Turismo / Antares
            p1 = f"The {name} is a stylish, swift sports cruiser engineered for agile coastal navigation. Equipped with Beneteau's proprietary Air Step hull technology, it planes rapidly, provides sharp handling, and delivers a cushioned ride through South Florida's open bays."
            p2 = f"The enclosed hardtop wheelhouse features an electric sunroof, allowing instant transition between an open roadster and an air-conditioned salon. {notes} The aft cockpit features modular sun loungers and easy boarding access."
            p3 = f"Designed for day charters and coastal getaways departing from Miami or Fort Lauderdale. Offered at ${day_r:,}/day (3-day minimum), it is an accessible, stylish, and high-energy choice for celebrating on the water."
            features = ["Patented Air Step 2 Hull", "Electric Opening Hardtop Sunroof", "Modular Cockpit Sunbeds", "Air-Conditioned Wheelhouse", "Integrated Swim Platform", "Bow Sun Lounger with Cup Holders"]
    elif "Ferretti" in name:
        p1 = f"The {name} is a triumph of Italian superyacht design from Ferretti Yachts. Engineered with the revolutionary 'All-Season Terrace' concept, it redefines the connection between indoor luxury and the open sea, offering unmatched beam, volume, and transoceanic stability."
        p2 = f"The interior showcases haute-couture Italian materials, custom Poltrona Frau leathers, and continuous floor-to-ceiling glass in the main salon. {notes} Dedicated crew quarters and galley ensure seamless white-glove service while preserving complete privacy for guests."
        p3 = f"The {name} is reserved for elite South Florida charters, milestone galas, and VIP coastal journeys. Available at ${day_r:,}/day or ${over_r:,}/night under our 3-day charter standard, it represents the absolute apex of luxury yachting."
        features = ["Covered 'All-Season' Bow Terrace", "Tri-Deck Superyacht Layout", "Separate Professional Crew Quarters", "Zero-Speed Gyro Stabilizers", "Full-Beam Master Stateroom Suite", "Beach Club Aft Platform"]
    else:
        p1 = f"The {name} is a distinguished {cat} offering exceptional luxury, safety, and craftsmanship throughout South Florida waters. Its proven naval architecture ensures a smooth, stable passage across Biscayne Bay and coastal waters."
        p2 = f"Accommodations are configured for supreme comfort and relaxation. {notes} Generous exterior decks provide sun loungers, shaded dining, and direct water access for water sports."
        p3 = f"Available for bespoke South Florida charters from Miami, Fort Lauderdale, or West Palm Beach. Planning rates are estimated at ${day_r:,}/day or ${over_r:,}/night (3-day minimum standard)."
        features = ["Proven Naval Architecture", "Generous Cockpit & Bow Sunbeds", "Air-Conditioned Staterooms", "Bespoke Yacht Sound System", "Swim Ladder & Bathing Platform", "Full Safety & Navigation Gear"]

    full_description = f"{p1}\n\n{p2}\n\n{p3}"
    return full_description, features

# Load workbook
with zipfile.ZipFile('/opt/applications/yatchbeast/Beast_Yatch_Charter_Pricing.xlsx') as z:
    ws1 = ET.fromstring(z.read('xl/worksheets/sheet1.xml'))
    ws2 = ET.fromstring(z.read('xl/worksheets/sheet2.xml'))
    ws3 = ET.fromstring(z.read('xl/worksheets/sheet3.xml'))

# Parse sheet 1
s1 = {}
for r in ws1.findall('.//{http://schemas.openxmlformats.org/spreadsheetml/2006/main}row')[9:]:
    vals = {}
    for c in r.findall('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}c'):
        ref = c.attrib.get('r', '')
        col = ''.join([ch for ch in ref if ch.isalpha()])
        v = c.find('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}v')
        t = c.find('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}is/{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t')
        val = ''
        if t is not None and t.text: val = t.text
        elif v is not None and v.text: val = v.text
        vals[col] = val
    m = vals.get('A', '').strip()
    if m:
        s1[m] = {
            'cat': vals.get('B', '').strip(),
            'baseB': int(vals.get('C', 0) or 0),
            'maxB': int(vals.get('D', 0) or 0),
            'day': int(vals.get('E', 0) or 0) if vals.get('E') else None,
            'over': int(vals.get('H', 0) or 0) if vals.get('H') else None,
            'famFit': vals.get('K', '').strip(),
            'sixFit': vals.get('L', '').strip(),
            'pub3Day': int(vals.get('M', 0) or 0) if vals.get('M') and vals.get('M').isdigit() else None
        }

# Parse sheet 2
s2 = {}
for r in ws2.findall('.//{http://schemas.openxmlformats.org/spreadsheetml/2006/main}row')[6:]:
    vals = {}
    for c in r.findall('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}c'):
        ref = c.attrib.get('r', '')
        col = ''.join([ch for ch in ref if ch.isalpha()])
        v = c.find('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}v')
        t = c.find('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}is/{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t')
        val = ''
        if t is not None and t.text: val = t.text
        elif v is not None and v.text: val = v.text
        vals[col] = val
    m = vals.get('A', '').strip()
    if m:
        s2[m] = {
            'dayQ': vals.get('C', '').strip(),
            'overQ': vals.get('D', '').strip(),
            'notes': vals.get('E', '').strip(),
            'spec': vals.get('F', '').strip(),
            'spec2': vals.get('G', '').strip()
        }

# Parse sheet 3
s3 = {}
for r in ws3.findall('.//{http://schemas.openxmlformats.org/spreadsheetml/2006/main}row')[6:]:
    vals = {}
    for c in r.findall('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}c'):
        ref = c.attrib.get('r', '')
        col = ''.join([ch for ch in ref if ch.isalpha()])
        v = c.find('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}v')
        t = c.find('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}is/{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t')
        val = ''
        if t is not None and t.text: val = t.text
        elif v is not None and v.text: val = v.text
        vals[col] = val
    qid = vals.get('A', '').strip()
    if qid:
        s3[qid] = {
            'boat': vals.get('B', '').strip(),
            'location': vals.get('C', '').strip(),
            'amount': vals.get('D', '').strip(),
            'basis': vals.get('F', '').strip(),
            'terms': vals.get('H', '').strip()
        }

vessels = []
for model_name, d1 in sorted(s1.items()):
    slug = to_slug(model_name)
    d2 = s2.get(model_name, {})
    notes = d2.get('notes', '')
    spec = d2.get('spec', '')
    spec2 = d2.get('spec2', '')
    day_q = d2.get('dayQ', '')
    over_q = d2.get('overQ', '')

    desc, feats = get_editorial_narrative(
        model_name, d1['cat'], d1['baseB'], d1['maxB'], d1['day'] or 0, d1['over'] or 0, notes, spec
    )

    # Market context
    market_context = []
    if day_q and day_q in s3:
        q = s3[day_q]
        market_context.append(f"Day rate benchmark ({day_q}): {q['boat']} in {q['location']} — {q['terms']}")
    if over_q and over_q in s3:
        q = s3[over_q]
        market_context.append(f"Overnight benchmark ({over_q}): {q['boat']} in {q['location']} — {q['terms']}")

    vessels.append({
        'slug': slug,
        'name': model_name,
        'category': d1['cat'],
        'baseBerths': d1['baseB'],
        'maxBerths': d1['maxB'],
        'dayHireEst': d1['day'],
        'overnightHireEst': d1['over'],
        'published3DayBase': d1['pub3Day'],
        'description': desc,
        'berthNotes': notes,
        'features': feats,
        'specUrl': spec,
        'additionalSpecUrl': spec2,
        'familyOvernightFit': d1['famFit'],
        'sixGuestOvernightFit': d1['sixFit'],
        'dayQuoteIds': day_q,
        'overnightQuoteIds': over_q,
        'marketBenchmark': " | ".join(market_context) if market_context else None,
        'images': [
            f"/catalog/{slug}/1.webp",
            f"/catalog/{slug}/2.webp",
            f"/catalog/{slug}/3.webp"
        ]
    })

print(f"Generated {len(vessels)} detailed vessels!")

with open('/srv/app-data/yatchbeast/frontend-source/src/data/vessels.json', 'w') as f:
    json.dump(vessels, f, indent=2)

print("Saved to /srv/app-data/yatchbeast/frontend-source/src/data/vessels.json")
