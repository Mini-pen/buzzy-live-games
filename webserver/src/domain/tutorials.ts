/** * Tutorial slide definition */
export interface TutorialSlide {
  title: string;
  description: string;
  icon?: string;
}

export interface GameTutorial {
  gameKind: string;
  title: string;
  slides: TutorialSlide[];
}

/** * Pre-made tutorials for each game type (evolution 4.4) */
export const GAME_TUTORIALS: Record<string, GameTutorial> = {
  quiz: {
    gameKind: "quiz",
    title: "Quiz QCM",
    slides: [
      {
        title: "Bienvenue au Quiz !",
        description: "Répondez aux questions à choix multiples en appuyant sur le buzzer après avoir sélectionné votre réponse.",
        icon: "📝",
      },
      {
        title: "Comment jouer ?",
        description: "1. Lisez la question\n2. Choisissez votre réponse (A, B, C, D)\n3. Appuyez sur BUZZ pour valider\n4. Gagnez des points si vous avez raison !",
        icon: "🎯",
      },
    ],
  },
  // * Rules from cahier-des-charges §4.9 (decided by Minipen, 23/12/2026) and the scoring code.
  quiz_speed: {
    gameKind: "quiz_speed",
    title: "QCM · Rapidité",
    slides: [
      {
        title: "Le plus rapide prend la main !",
        description:
          "Les réponses s'affichent, mais restent verrouillées. Buzze pour prendre la main : seul le joueur qui a la main choisit sa réponse.",
        icon: "⚡",
      },
      {
        title: "Comment jouer ?",
        description:
          "1. Buzze dès que tu penses savoir\n2. Quand tu as la main, choisis ta réponse et valide\n3. Bonne réponse : tu gagnes les points de la question\n4. Mauvaise réponse : tu ne peux plus jouer cette question, la main passe au suivant de la file",
        icon: "🎯",
      },
    ],
  },
  quiz_everyone: {
    gameKind: "quiz_everyone",
    title: "QCM · Tout le monde répond",
    slides: [
      {
        title: "Tout le monde répond !",
        description:
          "Chacun choisit sa réponse sur son téléphone, en même temps que les autres. Une seule validation par question.",
        icon: "🙋",
      },
      {
        title: "Comment jouer ?",
        description:
          "1. Touche une proposition\n2. Appuie sur le bouton pour valider\n3. Chaque bonne réponse gagne les points de la question\n4. Si le bonus de rapidité est activé : +1 point au premier qui valide la bonne réponse",
        icon: "✅",
      },
    ],
  },
  // * Rules from cahier des charges §4.11 (« Le plus de mots »), decided with Minipen on 31/12/2026.
  lexicon_list: {
    gameKind: "lexicon_list",
    title: "Le plus de mots",
    slides: [
      {
        title: "Écris le plus de mots possible !",
        description:
          "Une catégorie s'affiche (par exemple « pays d'Afrique »). Avant la fin du chrono, tape sur ton téléphone tous les mots qui y entrent, un par un, et envoie chacun avec Entrée.",
        icon: "✍️",
      },
      {
        title: "Comment gagner des points ?",
        description:
          "1. Chaque mot reconnu s'affiche en vert dans ta liste\n2. Barème habituel : un mot que tu es seul à trouver vaut 3 points, 2 si vous êtes deux, 1 au-delà\n3. Les mots inconnus sont jugés par l'animateur\n4. À la fin, on découvre aussi les mots que personne n'a trouvés",
        icon: "🏆",
      },
    ],
  },
  // * Rules decided by Minipen on 02/01/2027 (cahier des charges §4.11, patate chaude).
  lexicon_chain: {
    gameKind: "lexicon_chain",
    title: "Patate chaude",
    slides: [
      {
        title: "Ne garde pas la patate !",
        description:
          "Chacun son tour, tape un mot de la catégorie qui n'a pas encore été dit, avant la fin de ton temps (5 secondes en général). Tu peux préparer ton mot avant ton tour : il partira tout seul quand ce sera à toi.",
        icon: "🥔",
      },
      {
        title: "Qui gagne ?",
        description:
          "1. Temps écoulé : tu es éliminé\n2. Mot faux ou déjà dit : éliminé aussi, sauf si le « droit à l'erreur » est activé (tu réessaies dans ton temps)\n3. 1 point par mot trouvé\n4. Le dernier en jeu gagne 5 points de plus",
        icon: "🏆",
      },
    ],
  },
  // * Cahier des charges §4.11 (petit bac), règles proposées le 31/12/2026 et validées le 01/01/2027.
  lexicon_bac: {
    gameKind: "lexicon_bac",
    title: "Petit bac",
    slides: [
      {
        title: "Une lettre, une réponse par colonne !",
        description:
          "Une lettre est tirée. Pour chaque colonne (par exemple « Pays d'Afrique », « État américain »), écris une réponse qui commence par cette lettre avant la fin du temps.",
        icon: "🔤",
      },
      {
        title: "Comment gagner des points ?",
        description:
          "1. Réponse juste que personne d'autre n'a donnée : 2 points\n2. Réponse juste partagée : 1 point\n3. Grille pleine ? Appuie sur « Stop ! » : il ne reste que 10 secondes à tout le monde\n4. Les mots inconnus sont jugés par l'animateur",
        icon: "🏆",
      },
    ],
  },
  audio_blind: {
    gameKind: "audio_blind",
    title: "Blind Test Audio",
    slides: [
      {
        title: "Blind Test Musical !",
        description: "Écoutez l'extrait audio et devinez le titre et l'artiste.",
        icon: "🎵",
      },
      {
        title: "Comment jouer ?",
        description: "1. Écoutez l'extrait\n2. Buzzez dès que vous savez\n3. Donnez votre réponse à voix haute\n4. L'animateur valide ou invalide",
        icon: "🎤",
      },
    ],
  },
  progressive_guess: {
    gameKind: "progressive_guess",
    title: "Révélation Progressive",
    slides: [
      {
        title: "Devinez avec des Indices !",
        description: "Des indices visuels sont révélés progressivement. Devinez la réponse le plus tôt possible pour gagner plus de points.",
        icon: "🔍",
      },
      {
        title: "Comment jouer ?",
        description: "1. Regardez les indices qui apparaissent\n2. Buzzez dès que vous pensez savoir\n3. Donnez votre réponse à voix haute\n4. Plus vous buzzez tôt, plus vous gagnez de points !",
        icon: "⭐",
      },
    ],
  },
  image_buzz: {
    gameKind: "image_buzz",
    title: "Buzz sur Image",
    slides: [
      {
        title: "Répondez sur les Images !",
        description: "Une image apparaît à l'écran. Buzzez et répondez à voix haute.",
        icon: "🖼️",
      },
      {
        title: "Comment jouer ?",
        description: "1. Observez l'image\n2. Buzzez quand vous savez la réponse\n3. Donnez votre réponse à voix haute\n4. L'animateur valide et attribue les points",
        icon: "✅",
      },
    ],
  },
  free_buzz: {
    gameKind: "free_buzz",
    title: "Buzz Libre",
    slides: [
      {
        title: "Questions Libres !",
        description: "L'animateur pose des questions. Buzzez pour répondre !",
        icon: "💭",
      },
      {
        title: "Comment jouer ?",
        description: "1. Écoutez la question de l'animateur\n2. Buzzez dès que vous savez\n3. Répondez à voix haute\n4. L'animateur décide des points",
        icon: "🔔",
      },
    ],
  },
  video: {
    gameKind: "video",
    title: "Vidéo",
    slides: [
      {
        title: "Vidéo",
        description: "Profitez de la vidéo !",
        icon: "🎬",
      },
    ],
  },
};
