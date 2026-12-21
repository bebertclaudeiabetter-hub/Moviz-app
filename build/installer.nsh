; Installateur Moviz (NSIS) : textes en français et couleurs de la DA Orbite.
; Inclus par electron-builder (nsis.include).

!macro customHeader
  !ifdef MUI_BGCOLOR
    !undef MUI_BGCOLOR
  !endif
  !define MUI_BGCOLOR 0B0C13
  !ifdef MUI_TEXTCOLOR
    !undef MUI_TEXTCOLOR
  !endif
  !define MUI_TEXTCOLOR FFFFFF
  !ifdef MUI_WELCOMEPAGE_TITLE
    !undef MUI_WELCOMEPAGE_TITLE
  !endif
  !define MUI_WELCOMEPAGE_TITLE "Bienvenue dans l'installation de Moviz"
  !ifdef MUI_WELCOMEPAGE_TEXT
    !undef MUI_WELCOMEPAGE_TEXT
  !endif
  !define MUI_WELCOMEPAGE_TEXT "Moviz arrive sur ton ordinateur : tous les films et séries du site dans une vraie application.$\r$\n$\r$\n• Le site en direct, toujours à jour$\r$\n• Rich Presence Discord intégrée$\r$\n• Téléchargements rapides lisibles hors ligne$\r$\n• Mises à jour automatiques$\r$\n$\r$\nClique sur Suivant pour continuer."
  !ifdef MUI_FINISHPAGE_TITLE
    !undef MUI_FINISHPAGE_TITLE
  !endif
  !define MUI_FINISHPAGE_TITLE "Moviz est installé"
  !ifdef MUI_FINISHPAGE_TEXT
    !undef MUI_FINISHPAGE_TEXT
  !endif
  !define MUI_FINISHPAGE_TEXT "L'application est prête. Connecte-toi avec ton compte Moviz, puis lie ton compte Discord pour afficher ce que tu regardes."
  !ifdef MUI_UNCONFIRMPAGE_TEXT_TOP
    !undef MUI_UNCONFIRMPAGE_TEXT_TOP
  !endif
  !define MUI_UNCONFIRMPAGE_TEXT_TOP "Moviz va être désinstallé de cet ordinateur. Tes films téléchargés seront supprimés."
!macroend

!macro customInit
  ; Ferme une ancienne instance avant la mise à jour
  nsExec::Exec 'taskkill /IM "Moviz.exe" /F'
!macroend

!macro customUnInstall
  ; Lancement au démarrage et lien moviz:// retirés
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Moviz"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "fr.moviz.desktop"
  DeleteRegKey HKCU "Software\Classes\moviz"
  ; Désinstallation volontaire (pas une mise à jour) : films téléchargés et session supprimés
  ${ifNot} ${isUpdated}
    RMDir /r "$APPDATA\Moviz\offline"
    RMDir /r "$APPDATA\Moviz\offline-page"
  ${endIf}
!macroend
