import QtQuick
Image {
    property string sprite
    source: sprite ? Theme.art + sprite + ".png" : ""
    fillMode: Image.PreserveAspectFit
    smooth: false
    Accessible.ignored: true
}
