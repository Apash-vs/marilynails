const express = require("express");
const sqlite3 = require("sqlite3").verbose();
const path = require("path");

const app = express();
const PORT = 3000;

// ----------------------
// MIDDLEWARES
// ----------------------
app.use(express.json()); // lire le JSON envoyé par le front
app.use(express.static(path.join(__dirname))); // servir les fichiers statiques (HTML, CSS, JS)

// ----------------------
// ROUTES HTML
// ----------------------

// Page d'accueil : formulaire client
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Page prestataire (dashboard)
app.get("/prestataire", (req, res) => {
  res.sendFile(path.join(__dirname, "prestataire.html"));
});

// ----------------------
// CONFIG MARILYN'NAILS
// ----------------------

// Plage horaire : 9h -> 20h
const OPEN_MINUTES = 9 * 60; // 9h00
const CLOSE_MINUTES = 20 * 60; // 20h00

// Durée par défaut fallback (si jamais)
const DEFAULT_DURATION = 60;

// Prestations disponibles (id, label, prix de base, durée de base)
const PRESTATIONS = [
  {
    id: "semi",
    label: "Semi-permanent mains",
    basePrice: 35,
    baseDuration: 45
  },
  {
    id: "gel",
    label: "Gel mains (sans capsules)",
    basePrice: 45,
    baseDuration: 60
  },
  {
    id: "gel_capsules",
    label: "Gel avec capsules",
    basePrice: 55,
    baseDuration: 75
  }
];

// Options (add-ons) avec surcoût temps/prix
const OPTIONS = {
  capsule: {
    label: "Capsules",
    addPrice: 10,
    addDuration: 15
  },
  nailart: {
    label: "Motif personnalisé (fleurs, etc.)",
    addPrice: 5,
    addDuration: 10
  },
  initiale: {
    label: "Initiales",
    addPrice: 3,
    addDuration: 5
  }
};

// ----------------------
// BASE DE DONNÉES
// ----------------------

const db = new sqlite3.Database("marilynails.db", (err) => {
  if (err) {
    console.error("Erreur ouverture DB:", err.message);
    process.exit(1);
  }
  console.log("Base de données SQLite ouverte.");
});

// Création des tables si elles n'existent pas
db.serialize(() => {
  // Table clients
  db.run(
    `CREATE TABLE IF NOT EXISTS clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prenom TEXT NOT NULL,
      nom TEXT NOT NULL,
      email TEXT NOT NULL,
      telephone TEXT,
      source TEXT
    )`
  );

  // Table rendez-vous
  // date = "YYYY-MM-DD"
  // debut/fin = minutes depuis 00:00 (ex: 9h = 540)
  db.run(
    `CREATE TABLE IF NOT EXISTS rendezvous (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      debut INTEGER NOT NULL,
      fin INTEGER NOT NULL,
      statut TEXT NOT NULL DEFAULT 'confirme',
      motif_annulation TEXT,
      prestation TEXT,
      options TEXT,
      prix INTEGER,
      duree INTEGER,
      FOREIGN KEY(client_id) REFERENCES clients(id)
    )`
  );
});

// ----------------------
// FONCTIONS UTILITAIRES
// ----------------------

// Convertit "HH:MM" -> minutes depuis minuit
function timeToMinutes(timeStr) {
  const [h, m] = timeStr.split(":").map(Number);
  return h * 60 + m;
}

// Convertit minutes -> "HH:MM"
function minutesToTime(totalMinutes) {
  const h = Math.floor(totalMinutes / 60)
    .toString()
    .padStart(2, "0");
  const m = (totalMinutes % 60).toString().padStart(2, "0");
  return `${h}:${m}`;
}

// Retourne true si jour = lundi..vendredi
function isWeekday(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  const day = d.getDay(); // 0=dimanche, 1=lundi...6=samedi
  return day >= 1 && day <= 5;
}

// Vérifie s'il y a conflit (overlap) pour une date/début/fin
function checkConflict(dateStr, startMinutes, endMinutes) {
  return new Promise((resolve, reject) => {
    const sql = `
      SELECT COUNT(*) AS count
      FROM rendezvous
      WHERE date = ?
        AND statut = 'confirme'
        AND NOT (fin <= ? OR debut >= ?)
    `;
    db.get(sql, [dateStr, startMinutes, endMinutes], (err, row) => {
      if (err) return reject(err);
      resolve(row.count > 0);
    });
  });
}

// Trouve ou crée un client par email
function getOrCreateClient({ prenom, nom, email, telephone, source }) {
  return new Promise((resolve, reject) => {
    db.get(
      `SELECT id FROM clients WHERE email = ?`,
      [email],
      (err, row) => {
        if (err) return reject(err);
        if (row) {
          // client déjà existant
          return resolve(row.id);
        }
        // sinon on crée
        db.run(
          `INSERT INTO clients (prenom, nom, email, telephone, source)
           VALUES (?,?,?,?,?)`,
          [prenom, nom, email, telephone, source],
          function (err2) {
            if (err2) return reject(err2);
            resolve(this.lastID);
          }
        );
      }
    );
  });
}

// Calcul prix + durée pour une prestation + options
function computePrestation(prestationId, optionsArray) {
  const p = PRESTATIONS.find((x) => x.id === prestationId);
  if (!p) {
    throw new Error("Prestation inconnue");
  }

  let totalPrice = p.basePrice;
  let totalDuration = p.baseDuration;

  const labelsOptions = [];

  (optionsArray || []).forEach((optId) => {
    const opt = OPTIONS[optId];
    if (opt) {
      totalPrice += opt.addPrice;
      totalDuration += opt.addDuration;
      labelsOptions.push(opt.label);
    }
  });

  return {
    labelPrestation: p.label,
    optionsLabels: labelsOptions,
    duration: totalDuration,
    price: totalPrice
  };
}

// ----------------------
// ROUTES API
// ----------------------

// API : créneaux disponibles pour une date + durée
app.get("/api/slots", (req, res) => {
  const date = req.query.date;
  const duree = parseInt(req.query.duree || DEFAULT_DURATION, 10);

  if (!date) {
    return res.status(400).json({ error: "Date manquante." });
  }

  // On vérifie que c'est bien un jour ouvrable (lundi-vendredi)
  if (!isWeekday(date)) {
    return res.status(400).json({
      error: "Les rendez-vous sont ouverts du lundi au vendredi uniquement."
    });
  }

  // On récupère tous les rendez-vous confirmés ce jour-là
  const sql = `
    SELECT debut, fin
    FROM rendezvous
    WHERE date = ?
      AND statut = 'confirme'
  `;

  db.all(sql, [date], (err, rows) => {
    if (err) {
      console.error(err);
      return res.status(500).json({ error: "Erreur lecture rendez-vous." });
    }

    const bookings = rows || [];
    const step = 15; // pas de 15 minutes

    const slots = [];

    for (let start = OPEN_MINUTES; start + duree <= CLOSE_MINUTES; start += step) {
      const end = start + duree;

      // Vérifier que ce créneau ne chevauche aucun rendez-vous existant
      const overlap = bookings.some((b) => {
        return !(b.fin <= start || b.debut >= end);
      });

      if (!overlap) {
        slots.push(minutesToTime(start));
      }
    }

    return res.json({ slots });
  });
});

// API : créer un rendez-vous
app.post("/api/book", async (req, res) => {
  try {
    const {
      prenom,
      nom,
      email,
      telephone,
      date,          // "2026-08-30"
      heure,         // "10:30"
      prestationId,  // ex: "gel", "semi"
      options,       // tableau ou string
      source         // optionnel: "Instagram", "Google", ...
    } = req.body;

    if (!prenom || !nom || !email || !date || !heure || !prestationId) {
      return res.status(400).json({ error: "Champs obligatoires manquants." });
    }

    // Jour ouvrable ?
    if (!isWeekday(date)) {
      return res
        .status(400)
        .json({ error: "Les rendez-vous sont du lundi au vendredi uniquement." });
    }

    // Normaliser les options en tableau
    let optionsArray = [];
    if (Array.isArray(options)) {
      optionsArray = options;
    } else if (typeof options === "string" && options.trim() !== "") {
      try {
        if (options.startsWith("[") || options.startsWith("{")) {
          const parsed = JSON.parse(options);
          optionsArray = Array.isArray(parsed) ? parsed : [];
        } else {
          optionsArray = [options];
        }
      } catch {
        optionsArray = [options];
      }
    }

    // Calcul durée + prix
    let prestationInfo;
    try {
      prestationInfo = computePrestation(prestationId, optionsArray);
    } catch (e) {
      return res.status(400).json({ error: "Prestation inconnue." });
    }

    const duration = prestationInfo.duration;
    const price = prestationInfo.price;

    const startMinutes = timeToMinutes(heure);
    const endMinutes = startMinutes + duration;

    // Plage horaire 9h-20h
    if (startMinutes < OPEN_MINUTES || endMinutes > CLOSE_MINUTES) {
      return res.status(400).json({
        error: "Horaires disponibles : de 09:00 à 20:00 (en fonction de la durée)."
      });
    }

    // Vérifie conflit
    const hasConflict = await checkConflict(date, startMinutes, endMinutes);
    if (hasConflict) {
      return res
        .status(409)
        .json({ error: "Ce créneau est déjà pris. Choisissez une autre heure." });
    }

    // Crée ou récupère le client
    const clientId = await getOrCreateClient({
      prenom,
      nom,
      email,
      telephone: telephone || null,
      source: source || null
    });

    // Insère le rendez-vous
    db.run(
      `INSERT INTO rendezvous (client_id, date, debut, fin, statut, prestation, options, prix, duree)
       VALUES (?,?,?,?, 'confirme', ?, ?, ?, ?)`,
      [
        clientId,
        date,
        startMinutes,
        endMinutes,
        prestationInfo.labelPrestation,
        JSON.stringify(optionsArray),
        price,
        duration
      ],
      function (err) {
        if (err) {
          console.error(err);
          return res.status(500).json({ error: "Erreur lors de l'enregistrement." });
        }
        return res.status(201).json({
          message: "Rendez-vous confirmé.",
          id: this.lastID,
          prix: price,
          duree: duration
        });
      }
    );
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Erreur serveur." });
  }
});

// API : liste de tous les rendez-vous (vue prestataire)
app.get("/api/rendezvous", (req, res) => {
  const sql = `
    SELECT r.id, r.date, r.debut, r.fin, r.statut, r.motif_annulation,
           r.prestation, r.options, r.prix, r.duree,
           c.prenom, c.nom, c.email, c.telephone, c.source
    FROM rendezvous r
    JOIN clients c ON r.client_id = c.id
    ORDER BY r.date, r.debut
  `;
  db.all(sql, [], (err, rows) => {
    if (err) {
      console.error(err);
      return res.status(500).json({ error: "Erreur lecture rendez-vous." });
    }
    res.json(rows);
  });
});

// API : annuler un rendez-vous (prestataire)
app.post("/api/rendezvous/:id/annuler", (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { motif } = req.body;

  if (isNaN(id)) {
    return res.status(400).json({ error: "ID invalide." });
  }
  if (!motif) {
    return res
      .status(400)
      .json({ error: "Un motif d'annulation est obligatoire." });
  }

  const sql = `
    UPDATE rendezvous
    SET statut = 'annule_prestataire',
        motif_annulation = ?
    WHERE id = ?
  `;
  db.run(sql, [motif, id], function (err) {
    if (err) {
      console.error(err);
      return res.status(500).json({ error: "Erreur lors de l'annulation." });
    }
    if (this.changes === 0) {
      return res.status(404).json({ error: "Rendez-vous introuvable." });
    }
    res.json({ message: "Rendez-vous annulé avec motif." });
  });
});

// ----------------------
// DEMARRAGE SERVEUR
// ----------------------
app.listen(PORT, () => {
  console.log(`Serveur Marilyn'Nails sur http://localhost:${PORT}`);
});

// Fermer proprement la DB si process arrêté
process.on("SIGINT", () => {
  console.log("\nFermeture du serveur et de la base...");
  db.close((err) => {
    if (err) {
      console.error("Erreur fermeture DB:", err.message);
    } else {
      console.log("Base de données fermée proprement.");
    }
    process.exit(0);
  });
});